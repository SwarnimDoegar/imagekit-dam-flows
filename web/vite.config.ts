import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const dsl = fileURLToPath(new URL('../server/src/dsl', import.meta.url))

export default defineConfig({
  base: '/dam-flows/app/',
  plugins: [react()],
  resolve: { alias: { '@dsl': dsl } },
  server: {
    fs: { allow: ['.', dsl] },
    proxy: {
      '/dam-flows/api': process.env.DASHBOARD_URL ?? 'http://localhost:8080',
      '/media/api': process.env.DASHBOARD_URL ?? 'http://localhost:8080',
    },
  },
})
