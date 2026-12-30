// Servidor MCP por stdio: Claude lo lanza como proceso hijo y le habla por stdin/stdout.
import { setTimeout as sleep } from 'node:timers/promises'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { JobQueue } from '../main/queue'
import { migrateFromOldName } from '../main/store'
import { removeStaleTempDirs, removeTempDir } from './electron'
import { createServer } from './server'

/** Lo define vite.mcp.config.ts a partir de package.json. */
declare const __APP_VERSION__: string

const queue = new JobQueue()
const closing = new AbortController()

/** Al cerrarse Claude se cancelan las descargas: yt-dlp corre en su propio grupo de procesos y seguiría solo. */
async function shutdown(): Promise<void> {
  if (closing.signal.aborted) return
  // También cierra la actualización del motor, si hay una.
  closing.abort()
  // Aborta las llamadas en curso: un análisis a medias también tiene su yt-dlp.
  await handle.close().catch(() => undefined)
  // Primero las que esperan: si no, al cancelar una activa empezaría la siguiente.
  const jobs = queue.list().sort((a, b) => Number(b.status === 'queued') - Number(a.status === 'queued'))
  for (const job of jobs) queue.cancel(job.id)
  for (let i = 0; i < 50 && queue.activeCount() > 0; i++) await sleep(100)
  // Margen para que se lance taskkill (Windows) o termine de cerrarse yt-dlp.
  await sleep(200)
  try {
    removeTempDir()
  } finally {
    process.exit(0)
  }
}

migrateFromOldName()
removeStaleTempDirs()
process.stdin.on('end', () => void shutdown())
process.stdin.on('close', () => void shutdown())
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void shutdown())
const handle = serveStdio(() => createServer(queue, __APP_VERSION__, closing.signal), { onerror: (err) => console.error(err) })
