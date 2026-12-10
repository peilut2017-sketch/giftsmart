import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

// Builds ui/mcp-app.html (+ React, the ext-apps SDK and CSS, all inlined) into ONE file: dist/mcp-app.html.
export default defineConfig({
  root: 'ui',
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: { input: 'ui/mcp-app.html' },
  },
})
