// Sustituto mínimo de Electron para el servidor MCP, que corre en Node (o en la app con ELECTRON_RUN_AS_NODE).
// vite.mcp.config.ts lo pone en lugar de 'electron' para reutilizar los módulos de src/main sin cambiarlos.
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

/** Igual que productName en package.json: ajustes, historial y motor se comparten con la app. */
const APP_NAME = 'Kapta Descargador'

/** Raíz de la app: el repositorio en desarrollo o resources/app.asar una vez instalada. */
const root = resolve(__dirname, '..', '..')
// Instalada, binaries.ts usa process.resourcesPath, que Electron también define en modo Node.
const isPackaged = basename(root) === 'app.asar'

function appDataDir(): string {
  if (process.platform === 'win32') return process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support')
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
}

/** Carpeta de videos del sistema. Solo se usa si la app todavía no ha guardado una carpeta de descargas. */
export function videosDir(): string {
  if (process.platform === 'darwin') return join(homedir(), 'Movies')
  if (process.platform === 'linux') {
    try {
      const dirs = readFileSync(join(appDataDir(), 'user-dirs.dirs'), 'utf8')
      const dir = /^\s*XDG_VIDEOS_DIR="(\$HOME)?(\/[^"]*)"/m.exec(dirs)
      if (dir) return dir[1] ? join(homedir(), dir[2]) : dir[2]
    } catch {
      // Sin user-dirs.dirs se usa ~/Videos, como hace Electron.
    }
  }
  return join(homedir(), 'Videos')
}

// Carpeta temporal por proceso: la app borra la suya al iniciar y no debe llevarse las descargas del MCP.
const TEMP_PREFIX = 'kapta-mcp-'
const tempDir = join(tmpdir(), `${TEMP_PREFIX}${process.pid}`)

export function removeTempDir(): void {
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 })
}

/** Borra los temporales de servidores que ya no existen (cerrados a la fuerza). */
export function removeStaleTempDirs(): void {
  for (const name of readdirSync(tmpdir())) {
    const pid = name.startsWith(TEMP_PREFIX) ? Number(name.slice(TEMP_PREFIX.length)) : 0
    if (!Number.isInteger(pid) || pid <= 0) continue
    try {
      process.kill(pid, 0)
      if (pid !== process.pid) continue
    } catch (err) {
      // EPERM: existe, pero es de otro usuario.
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue
    }
    try {
      rmSync(join(tmpdir(), name), { recursive: true, force: true })
    } catch {
      // Limpieza opcional: no debe impedir que el servidor arranque.
    }
  }
}

export const app = {
  isPackaged,
  getAppPath: (): string => root,
  getPath(name: 'appData' | 'userData' | 'videos' | 'temp'): string {
    switch (name) {
      case 'appData':
        return appDataDir()
      case 'userData': {
        const dir = join(appDataDir(), APP_NAME)
        // Electron la crea al arrancar; aquí puede que la app no se haya abierto nunca.
        mkdirSync(dir, { recursive: true })
        return dir
      }
      case 'videos':
        return videosDir()
      case 'temp':
        return tempDir
    }
  }
}

export const net = { fetch: (url: string, init?: RequestInit): Promise<Response> => fetch(url, init) }

/** Sin Chromium no se puede redimensionar: los JPG se guardan tal cual y lo demás cuenta como imagen vacía. */
function imageFrom(data: Buffer) {
  const isJpeg = data[0] === 0xff && data[1] === 0xd8
  const image = {
    isEmpty: () => !isJpeg,
    getSize: () => ({ width: 0, height: 0 }),
    resize: () => image,
    toJPEG: () => data
  }
  return image
}

export const nativeImage = {
  createFromBuffer: imageFrom,
  createFromDataURL: (url: string) => imageFrom(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64')),
  createFromPath: (path: string) => imageFrom(readFileSync(path))
}
