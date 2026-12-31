import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DownloadRequest, MediaInfo } from '@shared/types'
import { JobQueue } from '../main/queue'
import { addHistory, getSettings, listHistory, migrateFromOldName, updateSettings } from '../main/store'
import { app } from './electron'
import { recodeForEditing } from '../main/ffmpeg'
import * as engine from '../main/ytdlp'
import { createServer, resolveOutputDir } from './server'

// Motor simulado: las pruebas no usan la red ni yt-dlp.
vi.mock('../main/ffmpeg', () => ({
  probe: async () => ({ vcodec: 'vp9' }),
  needsRecode: () => true,
  recodeForEditing: vi.fn((_f: string, _i: unknown, _p: unknown, signal: AbortSignal) =>
    new Promise<string>((_res, reject) => signal.addEventListener('abort', () => reject(new Error('Cancelado')))))
}))
vi.mock('../main/ytdlp', async (original) => ({
  ...(await original<typeof engine>()),
  analyze: vi.fn(),
  download: vi.fn(),
  updateEngine: vi.fn()
}))
const analyze = vi.mocked(engine.analyze)
const download = vi.mocked(engine.download)

const URL = 'https://ejemplo.com/v/1'
const media = (over: Partial<MediaInfo> = {}): MediaInfo => ({
  url: URL, id: '1', title: 'Mi video', platform: 'Web', duration: 12, qualities: [1080, 720], ...over
})

let dir: string
let queue: JobQueue
let client: Client

async function call(name: string, args: Record<string, unknown> = {}, options?: object) {
  const r = await client.callTool({ name, arguments: args }, options)
  const text = (r.content as { text: string }[])[0].text
  return { isError: !!r.isError, text, data: text.startsWith('{') ? JSON.parse(text) : undefined }
}
const lastRequest = (): DownloadRequest => download.mock.lastCall![1]

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kapta-test-'))
  // Datos de la app aislados: nunca se tocan los del usuario.
  for (const name of ['XDG_CONFIG_HOME', 'APPDATA', 'HOME', 'USERPROFILE']) vi.stubEnv(name, dir)
  analyze.mockReset().mockResolvedValue(media())
  download.mockReset().mockImplementation(async (id) => {
    const file = join(dir, `${id}.mp3`)
    writeFileSync(file, 'audio')
    return file
  })
  queue = new JobQueue()
  client = new Client({ name: 'pruebas', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await createServer(queue, '1.2.3').connect(b)
  await client.connect(a)
})

afterEach(async () => {
  await client.close()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('servidor MCP', () => {
  it('publica las herramientas', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name)).toEqual([
      'analyze_media', 'download_media', 'get_download', 'cancel_download', 'list_downloads', 'update_engine'
    ])
    expect(client.getServerVersion()?.version).toBe('1.2.3')
  })

  it('analiza un link sin devolver la miniatura', async () => {
    analyze.mockResolvedValue(media({ thumbnail: 'data:image/jpeg;base64,AAAA' }))
    const r = await call('analyze_media', { url: URL })
    expect(r.data).toMatchObject({ title: 'Mi video', qualities: ['1080p', '720p'], audio_only: false })
    expect(r.text).not.toContain('base64')
  })

  it('devuelve los errores del motor como texto legible', async () => {
    analyze.mockRejectedValue(new engine.UserError('Este contenido es privado.'))
    expect(await call('analyze_media', { url: URL })).toMatchObject({ isError: true, text: 'Este contenido es privado.' })
  })

  it('descarga, devuelve la ruta y la deja en el historial', async () => {
    const r = await call('download_media', { url: URL, mode: 'audio', audio_format: 'mp3', output_dir: dir })
    expect(r).toMatchObject({ isError: false, data: { status: 'done', mode: 'audio', audio_format: 'mp3', size_bytes: 5 } })
    expect(lastRequest()).toMatchObject({ outputDir: resolve(dir), quality: 0 })
    const list = await call('list_downloads', { query: 'MI VIDEO' })
    expect(list.data.library).toMatchObject([{ title: 'Mi video', file_path: r.data.file_path }])
    expect((await call('list_downloads', { query: 'otro' })).data).toMatchObject({ jobs: [], library: [] })
  })

  it('usa una calidad que exista y no analiza dos veces el mismo link', async () => {
    await call('analyze_media', { url: URL })
    const r = await call('download_media', { url: URL, mode: 'video', quality: 2160, editor_compatible: false })
    expect(r.data.quality).toBe('1080p')
    expect(analyze).toHaveBeenCalledTimes(1)
  })

  it('baja el audio, y lo avisa, si el link no tiene video', async () => {
    analyze.mockResolvedValue(media({ qualities: [] }))
    const r = await call('download_media', { url: URL, mode: 'video' })
    expect(r.data).toMatchObject({ mode: 'audio', note: expect.stringContaining('solo el audio') })
  })

  it('responde con el progreso si tarda, no duplica la descarga y se puede cancelar', async () => {
    download.mockImplementation((_id, _req, _dir, _cookies, cb, signal) => {
      cb.onProgress(40, 'Descargando')
      return new Promise((_res, reject) => signal.addEventListener('abort', () => reject(new engine.UserError('Cancelado'))))
    })
    const args = { url: URL, mode: 'audio', wait_seconds: 0 }
    const first = await call('download_media', args)
    expect(first.data).toMatchObject({ status: 'downloading' })
    expect(first.data.next_step).toContain(first.data.id)
    expect((await call('download_media', args)).data.id).toBe(first.data.id)
    expect(queue.list()).toHaveLength(1)
    expect(await call('update_engine')).toMatchObject({ isError: true })

    expect((await call('cancel_download', { id: first.data.id })).data.status).toBe('canceled')
    expect((await call('get_download', { id: first.data.id })).data.next_step).toBeUndefined()
  })

  it('avisa del progreso con un contador que siempre sube', async () => {
    download.mockImplementation(async (id, _req, _dir, _cookies, cb) => {
      cb.onStage('Uniendo video y audio')
      await new Promise((r) => setTimeout(r, 150))
      cb.onProgress(5, 'Descargando')
      const file = join(dir, `${id}.mp3`)
      writeFileSync(file, 'audio')
      return file
    })
    const seen: { progress: number; message?: string }[] = []
    await call('download_media', { url: URL, mode: 'audio' }, { onprogress: (p: (typeof seen)[number]) => seen.push(p) })
    expect(seen.map((p) => p.progress)).toEqual(seen.map((_, i) => i + 1))
    expect(seen.at(-1)?.message).toBe('Descargando (5 %)')
  })

  it('marca como error una descarga fallida', async () => {
    download.mockRejectedValue(new engine.UserError('No hay espacio suficiente en el disco.'))
    const r = await call('download_media', { url: URL, mode: 'audio' })
    expect(r).toMatchObject({ isError: true, data: { status: 'error', error: 'No hay espacio suficiente en el disco.' } })
  })

  it('rechaza ids desconocidos y carpetas relativas', async () => {
    expect((await call('get_download', { id: 'x' })).isError).toBe(true)
    expect((await call('download_media', { url: URL, output_dir: 'relativa' })).text).toContain('ruta absoluta')
    expect(download).not.toHaveBeenCalled()
  })

  it('al cancelar la optimización borra lo que bajó, pero no un archivo que ya existía', async () => {
    const file = join(dir, 'video.mp4')
    const cancelWhileRecoding = async () => {
      const { data } = await call('download_media', { url: URL, mode: 'video', editor_compatible: true, output_dir: dir, wait_seconds: 0 })
      await vi.waitFor(() => expect(queue.get(data.id)?.stage).toBe('Optimizando para edición'))
      expect((await call('cancel_download', { id: data.id })).data.status).toBe('canceled')
    }
    writeFileSync(file, 'anterior')
    await new Promise((r) => setTimeout(r, 50))
    download.mockImplementation(async () => file)
    await cancelWhileRecoding()
    expect(existsSync(file)).toBe(true)

    rmSync(file)
    download.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 50))
      writeFileSync(file, 'nuevo')
      return file
    })
    await cancelWhileRecoding()
    expect(existsSync(file)).toBe(false)
  })

  it('al optimizar un WebM entrega el MP4 y borra el original solo si lo bajó esa descarga', async () => {
    const webm = join(dir, 'video.webm')
    const mp4 = join(dir, 'video.mp4')
    const recode = async () => {
      vi.mocked(recodeForEditing).mockImplementationOnce(async () => {
        writeFileSync(mp4, 'h264')
        return mp4
      })
      const { data } = await call('download_media', { url: URL, mode: 'video', editor_compatible: true, output_dir: dir })
      expect(data).toMatchObject({ status: 'done', file_path: mp4 })
      expect(listHistory()[0].filePath).toBe(mp4)
    }
    writeFileSync(webm, 'anterior')
    await new Promise((r) => setTimeout(r, 50))
    // Otro programa toca sus metadatos (cambia ctime) durante la descarga: sigue siendo del usuario.
    download.mockImplementation(async () => {
      chmodSync(webm, 0o600)
      return webm
    })
    await recode()
    expect(existsSync(webm)).toBe(true)

    rmSync(webm)
    download.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 50))
      writeFileSync(webm, 'nuevo')
      return webm
    })
    await recode()
    expect(existsSync(webm)).toBe(false)
  })

  it('no ignora en silencio otro valor de editor_compatible', async () => {
    const args = { url: URL, mode: 'video', wait_seconds: 0 }
    const first = await call('download_media', { ...args, editor_compatible: true })
    const second = await call('download_media', { ...args, editor_compatible: false })
    expect(second).toMatchObject({ isError: true, text: expect.stringContaining(first.data.id) })
    await call('cancel_download', { id: first.data.id })
  })

  it('no pisa el historial si existe pero no se puede leer', () => {
    // Un directorio en su lugar da EISDIR: existe, pero la lectura falla.
    const base = process.platform === 'darwin' ? join(dir, 'Library', 'Application Support') : dir
    mkdirSync(join(base, 'Kapta Descargador', 'history.json'), { recursive: true })
    expect(() =>
      addHistory({ id: '1', title: 't', platform: 'Web', mode: 'audio', filePath: '/x', createdAt: 0 })
    ).toThrow(/EISDIR|EPERM|EACCES/)
  })

  it('aparta un historial o unos ajustes dañados antes de guardar encima', () => {
    const data = app.getPath('userData')
    writeFileSync(join(data, 'history.json'), '[{"id": "viejo"')
    writeFileSync(join(data, 'settings.json'), '{"defaultMode": ')
    addHistory({ id: 'n', title: 'Nuevo', platform: 'Web', mode: 'audio', filePath: join(dir, 'n.mp3'), createdAt: 1 })
    updateSettings({ defaultMode: 'audio' })
    expect(listHistory().map((h) => h.id)).toEqual(['n'])
    expect(getSettings().defaultMode).toBe('audio')
    const saved = readdirSync(data).filter((f) => f.endsWith('.bak')).sort()
    expect(saved.map((f) => readFileSync(join(data, f), 'utf8'))).toEqual(['[{"id": "viejo"', '{"defaultMode": '])
  })

  /** Otro proceso que toma el bloqueo de `file`; luego corre `then`. */
  async function lockElsewhere(file: string, then: string, ...args: string[]) {
    const script = `const fs = require('node:fs'), { DatabaseSync } = require('node:sqlite'), [file, data] = process.argv.slice(1)
      const lock = new DatabaseSync(file + '.lock'); lock.exec('BEGIN EXCLUSIVE'); console.log('listo'); ${then}`
    const child = spawn(process.execPath, ['-e', script, file, ...args])
    await new Promise((ready) => child.stdout.once('data', ready))
    return child
  }

  it('espera a que otro proceso termine de guardar el historial', async () => {
    const file = join(app.getPath('userData'), 'history.json')
    const other = JSON.stringify([{ id: 'otro', title: 'Otro', platform: 'Web', mode: 'audio', filePath: join(dir, 'o.mp3'), createdAt: 1 }])
    await lockElsewhere(file, 'setTimeout(() => { fs.writeFileSync(file, data); lock.close() }, 300)', other)
    addHistory({ id: 'n', title: 'Nuevo', platform: 'Web', mode: 'audio', filePath: join(dir, 'n.mp3'), createdAt: 2 })
    expect(listHistory().map((h) => h.id)).toEqual(['n', 'otro'])
  })

  it('la migración no pisa lo que otro proceso migró y guardó mientras tanto', async () => {
    const data = app.getPath('userData')
    const old = join(app.getPath('appData'), 'Descargador')
    const entry = (id: string) => ({ id, title: id, platform: 'Web', mode: 'audio', filePath: join(dir, id), createdAt: 1 })
    mkdirSync(old, { recursive: true })
    writeFileSync(join(old, 'history.json'), JSON.stringify([entry('viejo')]))
    const migrated = JSON.stringify([entry('nuevo'), entry('viejo')])
    await lockElsewhere(join(data, 'history.json'), 'setTimeout(() => { fs.writeFileSync(file, data); lock.close() }, 300)', migrated)
    migrateFromOldName()
    expect(listHistory().map((h) => h.id)).toEqual(['nuevo', 'viejo'])
  })

  it('migra los datos de la carpeta con el nombre anterior', () => {
    const old = join(app.getPath('appData'), 'Descargador')
    mkdirSync(old, { recursive: true })
    writeFileSync(join(old, 'settings.json'), '{"defaultMode": "audio"}')
    migrateFromOldName()
    expect(getSettings().defaultMode).toBe('audio')
  })

  it('el bloqueo se libera solo si el otro proceso se cierra a la fuerza', async () => {
    const child = await lockElsewhere(join(app.getPath('userData'), 'settings.json'), 'setInterval(() => lock, 1000)')
    const closed = new Promise((done) => child.once('close', done))
    child.kill('SIGKILL')
    await closed
    const start = Date.now()
    expect(updateSettings({ defaultMode: 'audio' }).defaultMode).toBe('audio')
    expect(Date.now() - start).toBeLessThan(2000)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('falla enseguida si la carpeta no se puede escribir', () => {
    const data = app.getPath('userData')
    chmodSync(data, 0o500)
    try {
      const start = Date.now()
      expect(() => updateSettings({ defaultMode: 'audio' })).toThrow()
      expect(Date.now() - start).toBeLessThan(1000)
    } finally {
      chmodSync(data, 0o700)
    }
  })

  it('resuelve ~ en la carpeta de destino', () => {
    expect(resolveOutputDir('~/Videos')).toBe(join(homedir(), 'Videos'))
    expect(resolveOutputDir('~')).toBe(resolve(homedir()))
    expect(() => resolveOutputDir('~otro/x')).toThrow()
  })
})
