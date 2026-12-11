import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const backendTarget = process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:8080'

function stripDemoDataPlugin(shouldStrip) {
  if (!shouldStrip) return null
  const targets = new Map([
    [path.resolve(__dirname, 'src/lib/mockUsers.js'), path.resolve(__dirname, 'src/lib/mockUsersStub.js')],
    [path.resolve(__dirname, 'src/api/db.js'), path.resolve(__dirname, 'src/api/dbStub.js')],
    [path.resolve(__dirname, 'src/api/listingsDemoApi.js'), path.resolve(__dirname, 'src/api/listingsDemoApiStub.js')]
  ])
  return {
    name: 'unimart-strip-demo-data',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || importer.includes('Stub.js')) return null
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      if (!resolved?.id) return null
      const cleanId = path.resolve(resolved.id.split('?')[0])
      return targets.get(cleanId) || null
    }
  }
}

function absoluteSocialMetaPlugin(siteOrigin) {
  const normalizedOrigin = String(siteOrigin || 'https://unimart-cloud.vercel.app').replace(/\/+$/, '')
  const absoluteOgImage = `${normalizedOrigin}/og-image.jpg`
  const canonicalUrl = `${normalizedOrigin}/`
  return {
    name: 'unimart-absolute-social-meta',
    transformIndexHtml(html) {
      return html
        .replace(
          /<meta\s+property="og:image"\s+content="[^"]*"\s*\/>/i,
          `<meta property="og:image" content="${absoluteOgImage}" />`
        )
        .replace(
          /<meta\s+property="og:url"\s+content="[^"]*"\s*\/>/i,
          `<meta property="og:url" content="${canonicalUrl}" />`
        )
        .replace(
          /<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/>/i,
          `<meta name="twitter:image" content="${absoluteOgImage}" />`
        )
    }
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const appMode = String(env.VITE_APP_MODE || process.env.VITE_APP_MODE || '').trim().toLowerCase()
  const rawDemoFlag = env.VITE_DEMO_MODE === 'true' || process.env.VITE_DEMO_MODE === 'true'
  const rawShowcaseFlag = env.VITE_PUBLIC_SHOWCASE === 'true' || process.env.VITE_PUBLIC_SHOWCASE === 'true'
  const isCloudBuild = appMode === 'cloud'
  const isDemoBuild = !isCloudBuild && (rawDemoFlag || appMode === 'demo' || appMode === 'showcase')
  const isShowcaseBuild = isDemoBuild && (rawShowcaseFlag || appMode === 'showcase')
  const explicitOrigin = env.VITE_PUBLIC_SITE_URL || process.env.VITE_PUBLIC_SITE_URL
  const siteOrigin = explicitOrigin || (isShowcaseBuild ? 'https://unimart-demo.vercel.app' : 'https://unimart-cloud.vercel.app')

  return {
    plugins: [
      stripDemoDataPlugin(!isDemoBuild),
      absoluteSocialMetaPlugin(siteOrigin),
      react()
    ].filter(Boolean),
    server: {
      proxy: {
        '/api': {
          target: backendTarget,
          changeOrigin: true,
        },
      },
    },
    preview: {
      proxy: {
        '/api': {
          target: backendTarget,
          changeOrigin: true,
        },
      },
    },
  }
})
