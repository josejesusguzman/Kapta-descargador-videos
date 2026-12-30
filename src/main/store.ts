// Ajustes e historial, guardados como JSON en la carpeta de datos de la app. Se leen del disco cada vez, sin copia en
// memoria: la app y el servidor MCP (src/mcp) comparten estos archivos y uno pisaría los cambios del otro.
import { app, nativeImage } from 'electron'
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, watchFile, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { AudioFormat, CookieBrowser, HistoryItem, Mode, Settings } from '@shared/types'
import { QUALITY_STEPS } from '@shared/types'

const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

const BUSY = ['EBUSY', 'EPERM', 'EACCES']

/** En Windows un archivo puede quedar bloqueado un instante (otro proceso, el antivirus): se reintenta hasta ~200 ms. */
function retryBusy<T>(fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 4 || !BUSY.includes(code)) throw err
      pause(50)
    }
  }
}

/** Un bloqueo más viejo que esto es de un proceso que se cerró a medias: guardar tarda milisegundos. */
const LOCK_STALE = 3000

/**
 * Lee, cambia y guarda `file` sin que otro proceso (la app o un servidor MCP) lo haga a la vez: el segundo en guardar
 * borraría el cambio del primero. El bloqueo es un archivo .lock que solo uno puede crear.
 */
function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`
  const deadline = Date.now() + 2 * LOCK_STALE
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'))
      break
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (!['EEXIST', ...BUSY].includes(code) || Date.now() > deadline) throw err
    }
    const since = retryBusy(() => statSync(lock, { throwIfNoEntry: false }))?.mtimeMs
    if (since !== undefined && Date.now() - since > LOCK_STALE) retryBusy(() => rmSync(lock, { force: true }))
    else pause(10)
  }
  try {
    return fn()
  } finally {
    retryBusy(() => rmSync(lock, { force: true }))
  }
}

/**
 * `strict`: si el archivo existe pero no se puede leer, falla en vez de devolver `fallback`. Es para leer antes de
 * escribir: guardar encima del valor por defecto borraría los datos del usuario. Si el JSON está dañado, lo aparta con
 * otro nombre para poder recuperarlo; si no puede apartarlo, también falla.
 */
function readJson<T>(file: string, fallback: T, strict = false): T {
  try {
    return JSON.parse(retryBusy(() => readFileSync(file, 'utf8'))) as T
  } catch (err) {
    if (strict && err instanceof SyntaxError) retryBusy(() => renameSync(file, `${file}.${Date.now()}.bak`))
    else if (strict && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return fallback
  }
}

/** Escritura atómica: primero a .tmp y luego renombrar, para no corromper el archivo si la app se cierra. */
function writeJson(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2))
  retryBusy(() => renameSync(tmp, file))
}

// ---------- Ajustes ----------

const settingsFile = (): string => join(app.getPath('userData'), 'settings.json')

function defaults(): Settings {
  return {
    outputDir: join(app.getPath('videos'), 'Kapta Descargador'),
    defaultMode: 'video',
    defaultQuality: 1080,
    audioFormat: 'mp3',
    editorCompatible: true,
    cookiesBrowser: 'none',
    autoUpdateEngine: true,
    lastEngineCheck: 0,
    onboardingDone: false,
    menuBar: true,
    loginItem: ''
  }
}

export function getSettings(strict = false): Settings {
  return { ...defaults(), ...readJson<Partial<Settings>>(settingsFile(), {}, strict) }
}

const MODES: Mode[] = ['video', 'audio']
const AUDIO: AudioFormat[] = ['mp3', 'm4a', 'wav']
const BROWSERS: CookieBrowser[] = ['none', 'firefox', 'edge', 'chrome']

/** Aplica solo los campos válidos; el renderer no es de confianza total. */
export function updateSettings(patch: Partial<Settings>): Settings {
  return withLock(settingsFile(), () => {
    const s = getSettings(true)
    if (typeof patch.outputDir === 'string' && isAbsolute(patch.outputDir)) s.outputDir = patch.outputDir
    if (patch.defaultMode && MODES.includes(patch.defaultMode)) s.defaultMode = patch.defaultMode
    if (patch.defaultQuality === 0 || QUALITY_STEPS.includes(patch.defaultQuality as never))
      s.defaultQuality = patch.defaultQuality as number
    if (patch.audioFormat && AUDIO.includes(patch.audioFormat)) s.audioFormat = patch.audioFormat
    if (typeof patch.editorCompatible === 'boolean') s.editorCompatible = patch.editorCompatible
    if (patch.cookiesBrowser && BROWSERS.includes(patch.cookiesBrowser)) s.cookiesBrowser = patch.cookiesBrowser
    if (typeof patch.autoUpdateEngine === 'boolean') s.autoUpdateEngine = patch.autoUpdateEngine
    if (typeof patch.lastEngineCheck === 'number') s.lastEngineCheck = patch.lastEngineCheck
    if (typeof patch.onboardingDone === 'boolean') s.onboardingDone = patch.onboardingDone
    if (typeof patch.menuBar === 'boolean') s.menuBar = patch.menuBar
    if (typeof patch.loginItem === 'string') s.loginItem = patch.loginItem
    writeJson(settingsFile(), s)
    return s
  })
}

// ---------- Cambio de nombre ----------

/**
 * La app se llamaba "Descargador" y su carpeta de datos cambió con el nombre. La primera vez con el nombre nuevo se
 * copian ajustes, historial y miniaturas de la carpeta anterior, que queda intacta. El motor no hace falta: se
 * vuelve a copiar solo.
 */
export function migrateFromOldName(): void {
  try {
    const dir = app.getPath('userData')
    const old = join(app.getPath('appData'), 'Descargador')
    const files = ['settings.json', 'history.json']
    if (old === dir || files.some((f) => existsSync(join(dir, f))) || !files.some((f) => existsSync(join(old, f)))) return
    mkdirSync(dir, { recursive: true })
    for (const name of [...files, 'thumbs']) {
      if (existsSync(join(old, name))) cpSync(join(old, name), join(dir, name), { recursive: true })
    }
  } catch {
    // Sin migración la app arranca igual, con ajustes nuevos.
  }
}

// ---------- Historial ----------

const MAX_HISTORY = 500
const historyFile = (): string => join(app.getPath('userData'), 'history.json')
const thumbsDir = (): string => join(app.getPath('userData'), 'thumbs')

function loadHistory(strict = false): HistoryItem[] {
  return readJson<HistoryItem[]>(historyFile(), [], strict)
}

/** Avisa cuando cambia el historial, también si lo cambió el servidor MCP. */
export function watchHistory(onChange: () => void): void {
  watchFile(historyFile(), { interval: 2000 }, onChange)
}

function thumbPath(id: string): string {
  return join(thumbsDir(), `${id}.jpg`)
}

/** Guarda la miniatura como JPG pequeño. Las que nativeImage no puede leer (WebP) se omiten. */
function saveThumb(id: string, dataUrl: string | undefined): boolean {
  if (!dataUrl) return false
  const img = nativeImage.createFromDataURL(dataUrl)
  if (img.isEmpty()) return false
  mkdirSync(thumbsDir(), { recursive: true })
  const small = img.getSize().width > 320 ? img.resize({ width: 320, quality: 'good' }) : img
  writeFileSync(thumbPath(id), small.toJPEG(82))
  return true
}

export function addHistory(item: Omit<HistoryItem, 'thumbnail' | 'exists'>, thumbDataUrl?: string): void {
  withLock(historyFile(), () => {
    const list = loadHistory(true)
    // Si se volvió a bajar al mismo archivo, la entrada vieja apunta a lo mismo: se reemplaza.
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].filePath === item.filePath) rmSync(thumbPath(list.splice(i, 1)[0].id), { force: true })
    }
    const hasThumb = saveThumb(item.id, thumbDataUrl)
    list.unshift({ ...item, thumbnail: hasThumb ? `${item.id}.jpg` : undefined })
    for (const old of list.splice(MAX_HISTORY)) rmSync(thumbPath(old.id), { force: true })
    writeJson(historyFile(), list)
  })
}

export function listHistory(): HistoryItem[] {
  return loadHistory().map((h) => {
    let thumbnail: string | undefined
    if (h.thumbnail) {
      try {
        thumbnail = `data:image/jpeg;base64,${readFileSync(thumbPath(h.id)).toString('base64')}`
      } catch {
        thumbnail = undefined
      }
    }
    return { ...h, thumbnail, exists: existsSync(h.filePath) }
  })
}

export function removeHistory(id: string): void {
  withLock(historyFile(), () => {
    const list = loadHistory(true)
    const i = list.findIndex((h) => h.id === id)
    if (i >= 0) {
      list.splice(i, 1)
      rmSync(thumbPath(id), { force: true })
      writeJson(historyFile(), list)
    }
  })
}

/** Últimas descargas cuyo archivo sigue en su lugar (sin leer las miniaturas, para el menú de macOS). */
export function recentHistory(limit: number): HistoryItem[] {
  const recent: HistoryItem[] = []
  for (const h of loadHistory()) {
    if (recent.length >= limit) break
    if (existsSync(h.filePath)) recent.push(h)
  }
  return recent
}

/** Miniatura de una entrada del historial como imagen nativa, o undefined si no tiene. */
export function historyThumb(item: HistoryItem): Electron.NativeImage | undefined {
  if (!item.thumbnail) return undefined
  const img = nativeImage.createFromPath(thumbPath(item.id))
  return img.isEmpty() ? undefined : img
}

export function historyHas(filePath: string): boolean {
  return loadHistory().some((h) => h.filePath === filePath)
}

/** Ícono para arrastrar un archivo: su miniatura si existe, si no el ícono de la app. */
export function dragIconFor(filePath: string, fallback: Electron.NativeImage): Electron.NativeImage {
  const h = loadHistory().find((x) => x.filePath === filePath)
  if (h?.thumbnail) {
    const img = nativeImage.createFromPath(thumbPath(h.id))
    if (!img.isEmpty()) return img.resize({ width: 96, quality: 'good' })
  }
  return fallback
}

export function fileSize(path: string): number | undefined {
  try {
    return statSync(path).size
  } catch {
    return undefined
  }
}
