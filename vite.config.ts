import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    {
      // The opening animation is part of the page itself, so it plays before any script has loaded
      name: 'gs-intro',
      transformIndexHtml: {
        order: 'post',
        handler: html => html.replace('<!-- intro -->', () => readFileSync(new URL('./src/intro/intro.html', import.meta.url), 'utf8')),
      },
    },
  ],
})
