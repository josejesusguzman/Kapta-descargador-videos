// Cola de descargas: hasta 2 en paralelo, con cancelar, reintentar y post-proceso para edición.
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { readdirSync, rmSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import type { DownloadRequest, Job } from '@shared/types'
import { needsRecode, probe, recodeForEditing } from './ffmpeg'
import { addHistory, fileSize, getSettings } from './store'
import { download, UserError } from './ytdlp'

const CONCURRENCY = 2

/** El archivo se creó o se movió a su lugar después de `time` (ctime cambia al renombrar). */
function createdSince(file: string, time: number): boolean {
  try {
    return statSync(file).ctimeMs >= time
  } catch {
    return false
  }
}

/** Nombres que ya hay en la carpeta (vacío si aún no existe). */
function namesIn(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir))
  } catch {
    return new Set()
  }
}

export class JobQueue extends EventEmitter<{ update: [Job]; done: [Job]; failed: [Job]; removed: [string]; history: [] }> {
  private jobs = new Map<string, Job>()
  private controllers = new Map<string, AbortController>()
  private lastEmit = new Map<string, number>()

  list(): Job[] {
    return [...this.jobs.values()]
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id)
  }

  activeCount(): number {
    return this.list().filter((j) => j.status === 'downloading' || j.status === 'processing').length
  }

  add(request: DownloadRequest): Job {
    const job: Job = {
      id: randomUUID(),
      request,
      status: 'queued',
      percent: 0,
      stage: 'En espera',
      createdAt: Date.now()
    }
    this.jobs.set(job.id, job)
    this.emitUpdate(job, true)
    this.pump()
    return job
  }

  cancel(id: string): void {
    const job = this.jobs.get(id)
    if (!job) return
    if (job.status === 'queued') {
      this.patch(job, { status: 'canceled', stage: 'Cancelado' }, true)
      return
    }
    this.controllers.get(id)?.abort()
  }

  retry(id: string): void {
    const job = this.jobs.get(id)
    if (!job || !['error', 'canceled'].includes(job.status)) return
    this.patch(job, { status: 'queued', percent: 0, stage: 'En espera', error: undefined, speed: undefined, eta: undefined }, true)
    this.pump()
  }

  dismiss(id: string): void {
    const job = this.jobs.get(id)
    if (job && !['downloading', 'processing'].includes(job.status)) {
      this.jobs.delete(id)
      this.emit('removed', id)
    }
  }

  private pump(): void {
    while (this.activeCount() < CONCURRENCY) {
      const next = this.list().find((j) => j.status === 'queued')
      if (!next) return
      void this.run(next)
    }
  }

  private async run(job: Job): Promise<void> {
    const controller = new AbortController()
    this.controllers.set(job.id, controller)
    const { signal } = controller
    const settings = getSettings()
    let filePath: string | undefined
    const startedAt = Date.now()
    const outputDir = job.request.outputDir || settings.outputDir
    // yt-dlp reutiliza sin tocarlo un archivo que ya estaba: ese es del usuario y nunca se borra.
    const before = namesIn(outputDir)
    let isOurs = false
    this.patch(job, { status: 'downloading', stage: 'Preparando', percent: 0 }, true)

    try {
      filePath = await download(
        job.id,
        job.request,
        outputDir,
        settings.cookiesBrowser,
        {
          onProgress: (percent, stage, speed, eta) => this.patch(job, { percent, stage, speed, eta }),
          onStage: (stage) => this.patch(job, { status: 'processing', stage, percent: 100, speed: undefined, eta: undefined }, true)
        },
        signal
      )
      isOurs = !before.has(basename(filePath)) && createdSince(filePath, startedAt)

      if (job.request.mode === 'video' && job.request.editorCompatible) {
        const info = await probe(filePath)
        if (needsRecode(info.vcodec)) {
          this.patch(job, { status: 'processing', stage: 'Optimizando para edición', percent: 0, speed: undefined, eta: undefined }, true)
          const original = filePath
          filePath = await recodeForEditing(original, info, (percent) => this.patch(job, { percent }), signal)
          // El original en otro formato (p. ej. .webm) sobra, salvo que ya estuviera de una descarga anterior.
          if (filePath !== original && isOurs) {
            try {
              rmSync(original, { force: true })
            } catch (err) {
              // El MP4 ya está listo: no poder borrar el original (abierto en otro programa) no es un error.
              console.error('No se pudo borrar el original:', err)
            }
          }
        }
      }

      this.patch(job, { status: 'done', stage: 'Listo', percent: 100, filePath, speed: undefined, eta: undefined }, true)
      try {
        addHistory(
          {
            id: job.id,
            title: job.request.title,
            platform: job.request.platform,
            mode: job.request.mode,
            filePath,
            size: fileSize(filePath),
            createdAt: Date.now()
          },
          job.request.thumbnail
        )
      } catch (err) {
        // El archivo ya está en su carpeta: no poder anotarlo no convierte la descarga en un error.
        console.error('No se pudo guardar en el historial:', err)
      }
      this.emit('history')
      this.emit('done', job)
    } catch (err) {
      if (signal.aborted) {
        // Si se canceló durante la optimización, no dejar el archivo sin optimizar. Si ya estaba de una descarga
        // anterior (yt-dlp lo reutiliza sin tocarlo), es del usuario y se conserva.
        if (filePath && isOurs) rmSync(filePath, { force: true })
        this.patch(job, { status: 'canceled', stage: 'Cancelado', speed: undefined, eta: undefined }, true)
      } else {
        const message = err instanceof UserError ? err.message : `Error inesperado: ${(err as Error).message}`
        this.patch(job, { status: 'error', stage: 'Error', error: message, speed: undefined, eta: undefined }, true)
        this.emit('failed', job)
      }
    } finally {
      this.controllers.delete(job.id)
      this.pump()
    }
  }

  private patch(job: Job, changes: Partial<Job>, force = false): void {
    Object.assign(job, changes)
    this.emitUpdate(job, force)
  }

  /** Limita los eventos de progreso a ~8 por segundo por descarga. */
  private emitUpdate(job: Job, force: boolean): void {
    const now = Date.now()
    if (!force && now - (this.lastEmit.get(job.id) ?? 0) < 120) return
    this.lastEmit.set(job.id, now)
    this.emit('update', { ...job })
  }
}
