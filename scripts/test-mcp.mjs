#!/usr/bin/env node
// Prueba real del servidor MCP: lo lanza como lo haría Claude y descarga con yt-dlp y FFmpeg desde un servidor local.
// Los datos de la app van a una carpeta temporal. En macOS y Linux.
//
//   node scripts/test-mcp.mjs <ejecutable> <ruta de out/mcp/index.js> [--online]
//
// --online: además prueba sitios reales y la actualización del motor. Solo informa: dependen de la red.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const [command, script] = process.argv.slice(2)
const online = process.argv.includes('--online')
const isMac = process.platform === 'darwin'
const bin = path.resolve(import.meta.dirname, '..', 'resources', 'bin', `${isMac ? 'mac' : 'linux'}-${process.arch}`)
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'kapta-prueba-')))
const www = path.join(root, 'www')
const home = path.join(root, 'home')
// Temporales propios: los de otro servidor MCP abierto en este equipo no cuentan.
const tmp = path.join(root, 'tmp')
for (const dir of [www, home, tmp]) mkdirSync(dir)

const source = ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:d=3', '-f', 'lavfi', '-i', 'sine=d=3']
execFileSync(path.join(bin, 'ffmpeg'), [...source, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'aac', '-f', 'dash', 'vp9.mpd'], { cwd: www })
execFileSync(path.join(bin, 'ffmpeg'), [...source, '-c:v', 'libx264', '-c:a', 'aac', 'h264.mp4'], { cwd: www })

const TYPES = { '.mpd': 'application/dash+xml', '.mp4': 'video/mp4', '.m4s': 'video/mp4' }
const site = http.createServer((req, res) => {
  const name = path.basename(req.url)
  if (name === 'mudo') return // Acepta la conexión y nunca responde.
  const file = path.join(www, name === 'lento.mp4' ? 'h264.mp4' : name)
  if (!existsSync(file)) return res.writeHead(404).end()
  const body = readFileSync(file)
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'content-length': body.length })
  if (name !== 'lento.mp4') return res.end(body)
  res.write(body.subarray(0, 20000)) // El resto no llega nunca.
})
await new Promise((ready) => site.listen(0, '127.0.0.1', ready))
const base = `http://127.0.0.1:${site.address().port}`

async function connect() {
  const env = { ...process.env, HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: path.join(home, '.config'), ELECTRON_RUN_AS_NODE: '1' }
  const client = new Client({ name: 'prueba', version: '1.0.0' })
  await client.connect(new StdioClientTransport({ command, args: [script], env, stderr: 'inherit' }))
  return client
}
async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args })
  const { text } = r.content[0]
  return { isError: !!r.isError, text, ...(text.startsWith('{') ? JSON.parse(text) : {}) }
}
/** Procesos yt-dlp lanzados desde esta prueba. */
const engines = () =>
  execFileSync('ps', ['-Aww', '-o', 'args='], { encoding: 'utf8', maxBuffer: 1 << 26 })
    .split('\n')
    .filter((l) => l.includes(home) && l.includes('yt-dlp')).length
async function waitFor(what, check) {
  for (let i = 0; i < 150; i++) {
    if (check()) return
    await sleep(100)
  }
  assert.fail(`No ocurrió: ${what}`)
}
const temps = () => readdirSync(tmp).filter((f) => f.startsWith('kapta-mcp-'))
const step = (text) => console.log(`✓ ${text}`)

let client
try {
  client = await connect()
  assert.equal((await client.listTools()).tools.length, 6)
  step(`servidor ${client.getServerVersion().version} con 6 herramientas`)

  const info = await call(client, 'analyze_media', { url: `${base}/vp9.mpd` })
  assert.deepEqual(info.qualities, ['720p'], info.text)
  const video = await call(client, 'download_media', { url: `${base}/vp9.mpd`, mode: 'video', editor_compatible: true })
  assert.equal(video.status, 'done', video.text)
  assert.equal(path.dirname(video.file_path), path.join(home, isMac ? 'Movies' : 'Videos', 'Kapta Descargador'))
  const codec = execFileSync(path.join(bin, 'ffprobe'), ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', video.file_path], { encoding: 'utf8' })
  assert.equal(codec.trim(), 'h264')
  step(`video VP9 convertido a H.264: ${path.relative(home, video.file_path)}`)

  for (const format of ['mp3', 'm4a', 'wav']) {
    const audio = await call(client, 'download_media', { url: `${base}/h264.mp4`, mode: 'audio', audio_format: format, output_dir: '~/Proyecto' })
    assert.equal(audio.file_path, path.join(home, 'Proyecto', `h264 [h264].${format}`), audio.text)
  }
  step('audio MP3, M4A y WAV en otra carpeta')

  const data = isMac ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config')
  assert.equal(JSON.parse(readFileSync(path.join(data, 'Kapta Descargador', 'history.json'), 'utf8')).length, 4)
  assert.equal((await call(client, 'list_downloads')).library.length, 4)
  step('historial en la carpeta de datos de la app')

  assert.equal((await call(client, 'analyze_media', { url: `${base}/nada` })).isError, true)
  const slow = await call(client, 'download_media', { url: `${base}/lento.mp4`, mode: 'audio', wait_seconds: 5 })
  assert.equal(slow.status, 'downloading', slow.text)
  assert.ok(engines() > 0)
  assert.equal((await call(client, 'cancel_download', { id: slow.id })).status, 'canceled')
  await waitFor('yt-dlp se cierra al cancelar', () => engines() === 0)
  step('cancelar cierra yt-dlp')

  if (online) {
    for (const url of ['https://www.youtube.com/watch?v=jNQXAC9IVRw', 'https://vimeo.com/76979871']) {
      const r = await call(client, 'download_media', { url, mode: 'video', quality: 360, wait_seconds: 40 }).catch((err) => ({ text: err.message }))
      console.log(`· ${url}: ${r.status ?? 'error'} ${r.file_path ?? r.error ?? r.text}`)
      // Lo que siga en curso no debe afectar las pruebas de abajo.
      if (r.id) await call(client, 'cancel_download', { id: r.id })
    }
    const r = await call(client, 'update_engine').catch((err) => ({ text: err.message }))
    console.log(`· update_engine: ${r.message ?? r.text}`)
    // Si se agotó la espera, la actualización sigue hasta cerrar el servidor: las pruebas de abajo usan uno nuevo.
    await client.close()
    // Antes de abrir otro: al arrancar, el nuevo borraría los temporales que este hubiera dejado.
    await waitFor('el servidor borra sus temporales al cerrarse', () => temps().length === 0)
    client = await connect()
  }

  await waitFor('no queda nada en curso', () => engines() === 0)
  const pending = call(client, 'analyze_media', { url: `${base}/mudo` }).catch(() => undefined)
  await waitFor('empieza el análisis', () => engines() > 0)
  await client.close()
  await pending
  await waitFor('yt-dlp se cierra con el servidor', () => engines() === 0)
  assert.deepEqual(temps(), [])
  step('cerrar Claude no deja procesos ni temporales')
} finally {
  await client?.close().catch(() => undefined)
  site.closeAllConnections()
  site.close()
  rmSync(root, { recursive: true, force: true })
}
