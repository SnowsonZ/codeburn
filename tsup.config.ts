import { defineConfig } from 'tsup'
import { cp } from 'node:fs/promises'

export default defineConfig({
  entry: ['src/main.ts', 'src/parse-worker.ts'],
  format: ['esm'],
  target: 'node20',
  outDir: 'dist',
  clean: true,
  async onSuccess() {
    await cp('mac/Widgets/Vinyl', 'dist/vinyl', { recursive: true })
  },
  splitting: false,
  sourcemap: true,
  dts: false,
  external: ['@modelcontextprotocol/sdk', 'zod'],
})
