import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recodeForEditing } from './ffmpeg'

// FFmpeg simulado: escribe la salida (último argumento) y falla si es WebM, que no admite H.264, o si se llama «falla».
vi.mock('node:child_process', () => ({
  execFile: (_f: string, _a: string[], _o: unknown, cb: (err: null) => void) => cb(null),
  spawn: (_f: string, args: string[]) => {
    const output = args[args.length - 1]
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: { resume: () => undefined } })
    setImmediate(() => {
      const ok = !output.endsWith('.webm') && !basename(output).startsWith('falla')
      writeFileSync(output, ok ? 'h264' : 'a medias')
      child.emit('close', ok ? 0 : 1)
    })
    return child
  }
}))

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'kapta-ffmpeg-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const recode = (file: string): Promise<string> => recodeForEditing(file, { height: 720 }, () => undefined, new AbortController().signal)

it('un WebM se optimiza a un MP4 y conserva el original', async () => {
  const webm = join(dir, 'Mi v1.5 [id] 720p.webm')
  writeFileSync(webm, 'vp9')
  const out = await recode(webm)
  expect(out).toBe(join(dir, 'Mi v1.5 [id] 720p.mp4'))
  expect(readFileSync(out, 'utf8')).toBe('h264')
  expect(existsSync(webm)).toBe(true)
})

it('no pisa otro MP4 que ya estaba en la carpeta', async () => {
  const webm = join(dir, 'video.webm')
  writeFileSync(webm, 'vp9')
  writeFileSync(join(dir, 'video.mp4'), 'del usuario')
  expect(await recode(webm)).toBe(join(dir, 'video (2).mp4'))
  expect(await recode(webm)).toBe(join(dir, 'video (3).mp4'))
  expect(readFileSync(join(dir, 'video.mp4'), 'utf8')).toBe('del usuario')
})

it.each([false, true])('no toca un .editando.mp4 ajeno (con error de FFmpeg: %s)', async (fails) => {
  const webm = join(dir, fails ? 'falla.webm' : 'video.webm')
  const other = webm.replace('.webm', '.editando.mp4')
  writeFileSync(webm, 'vp9')
  writeFileSync(other, 'del usuario')
  if (fails) await expect(recode(webm)).rejects.toThrow('No se pudo optimizar')
  else await recode(webm)
  expect(readFileSync(other, 'utf8')).toBe('del usuario')
  expect(readdirSync(dir)).toHaveLength(fails ? 2 : 3)
})

it('borra su temporal si no puede poner el MP4 en su lugar', async () => {
  // Una carpeta con ese nombre hace fallar el renombrado final.
  mkdirSync(join(dir, 'video.mp4'))
  await expect(recode(join(dir, 'video.mp4'))).rejects.toThrow()
  expect(readdirSync(dir)).toEqual(['video.mp4'])
})

it('un MP4 se reemplaza en el mismo lugar, sin dejar temporales', async () => {
  const mp4 = join(dir, 'video.mp4')
  writeFileSync(mp4, 'av1')
  expect(await recode(mp4)).toBe(mp4)
  expect(readFileSync(mp4, 'utf8')).toBe('h264')
  expect(readdirSync(dir)).toEqual(['video.mp4'])
})
