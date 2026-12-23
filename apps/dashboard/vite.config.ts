import { defineConfig } from 'vitest/config'
import type { ProxyOptions } from 'vite'
import react from '@vitejs/plugin-react'

export function localApiProxy(target = 'http://127.0.0.1:8787'): ProxyOptions {
  const url = new URL(target)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('The API proxy target must be an HTTP loopback origin')
  }
  return {
    target: url.origin,
    changeOrigin: true,
    configure(proxy) {
      proxy.on('proxyReq', (proxyRequest, request) => {
        if (request.headers.origin) proxyRequest.setHeader('origin', url.origin)
      })
    },
    bypass(request, response) {
      const host = request.headers.host ?? ''
      const origin = request.headers.origin
      const readOnly = request.method === 'GET' || request.method === 'HEAD'
      if (!/^127\.0\.0\.1:\d+$/.test(host) || (origin && origin !== `http://${host}`) || (!readOnly && !origin) || request.headers['sec-fetch-site'] === 'cross-site') {
        if (!response) return false
        response.statusCode = 403
        response.end('Forbidden')
        return '/__forbidden'
      }
    },
  }
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': localApiProxy(),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/test/setup.ts',
  },
})
