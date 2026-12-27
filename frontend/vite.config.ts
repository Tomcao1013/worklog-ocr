// @ts-ignore The frontend does not install @types/node.
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

declare const __dirname: string

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(readFileSync(`${__dirname}/../VERSION`, 'utf8').trim()),
  },
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
    },
  },
})
