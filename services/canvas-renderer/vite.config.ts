import { resolve } from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
    root: resolve('src/browser'),
    publicDir: false,
    resolve: { conditions: ['browser'] },
    build: {
        outDir: resolve('dist/browser'),
        emptyOutDir: true,
        assetsInlineLimit: 0,
        target: 'esnext',
    },
})
