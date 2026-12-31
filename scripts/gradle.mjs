// Ejecuta el wrapper de Gradle de android/ en cualquier sistema: gradlew.bat en Windows, ./gradlew en macOS y Linux.
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const args = process.argv.slice(2)
const options = { cwd: path.resolve(import.meta.dirname, '..', 'android'), stdio: 'inherit' }
const result =
  process.platform === 'win32'
    ? spawnSync(['.\\gradlew.bat', ...args].join(' '), { ...options, shell: true })
    : spawnSync('./gradlew', args, options)
if (result.error) console.error(result.error.message)
process.exit(result.status ?? 1)
