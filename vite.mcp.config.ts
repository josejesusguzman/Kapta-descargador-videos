// Compila el servidor MCP a un solo archivo sin dependencias: out/mcp/index.js.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'

const { version } = JSON.parse(readFileSync(resolve('package.json'), 'utf8'))

export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared'), electron: resolve('src/mcp/electron.ts') } },
  define: { __APP_VERSION__: JSON.stringify(version) },
  publicDir: false,
  ssr: { noExternal: true },
  build: {
    ssr: 'src/mcp/index.ts',
    outDir: 'out/mcp',
    target: 'node22',
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.js', inlineDynamicImports: true } }
  }
})
