import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  server: { proxy: { '/parse': 'http://127.0.0.1:1337' } },
  preview: { allowedHosts: ['healthinformationbanking-60tpwmyg.b4a.run', 'healthinformationbanking.org'] },
  plugins: [
    react(),
    nodePolyfills({
      include: ['events', 'stream', 'util', 'buffer'],
      globals: {
        process: true,
        Buffer: true,
      },
    }),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Health Information Banking',
        short_name: 'HIB',
        description: 'Patient-controlled health record management',
        theme_color: '#1976d2',
        background_color: '#ffffff',
        display: 'standalone',
        start_url: '/',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
        ]
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        runtimeCaching: [
          {
            urlPattern: /\/parse\//,
            handler: 'NetworkFirst',
            options: { cacheName: 'api-cache', expiration: { maxEntries: 50, maxAgeSeconds: 300 } }
          }
        ]
      }
    })
  ],
  define: {
    'process.env': {},
  },
  build: {
    commonjsOptions: {
      include: [/parse/, /node_modules/],
    },
  },
})
