import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

const PROJECT_REF = /^[a-z0-9]{20}$/
const PUBLISHABLE_KEY = /^sb_publishable_[a-zA-Z0-9_-]+$/

function isPublicSupabaseKey(key, projectRef) {
  if (PUBLISHABLE_KEY.test(key)) {
    return true
  }

  const jwt = key.match(/^[a-zA-Z0-9_-]+\.([a-zA-Z0-9_-]+)\.[a-zA-Z0-9_-]+$/)
  if (!jwt) {
    return false
  }

  try {
    const claims = JSON.parse(Buffer.from(jwt[1], 'base64url').toString('utf8'))
    return claims?.role === 'anon' && claims.ref === projectRef
  } catch {
    return false
  }
}

function devPagesAccess() {
  return {
    name: 'manimani-dev-pages-access',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: '_worker.js',
        source: readFileSync(new URL('./cloudflare/pages-dev-access.js', import.meta.url), 'utf8'),
      })
      this.emitFile({
        type: 'asset',
        fileName: '_routes.json',
        source: JSON.stringify({ version: 1, include: ['/*'], exclude: [] }),
      })
    },
  }
}

export default defineConfig(({ mode, command, isPreview }) => {
  if (mode !== 'development' && mode !== 'production') {
    throw new Error('Use Vite mode development or production.')
  }

  const appEnv = mode === 'development' ? 'DEV' : 'PROD'
  if (appEnv === 'PROD' && command === 'serve' && !isPreview) {
    throw new Error('The Vite development server requires DEV mode.')
  }

  const env = loadEnv(mode, process.cwd(), ['VITE_', 'SUPABASE_'])
  if (env.VITE_APP_ENV !== appEnv) {
    throw new Error(`Set VITE_APP_ENV to ${appEnv} for Vite mode ${mode}.`)
  }

  const { SUPABASE_DEV_PROJECT_REF: devRef, SUPABASE_PROD_PROJECT_REF: prodRef } = env
  if (!PROJECT_REF.test(devRef) || !PROJECT_REF.test(prodRef) || devRef === prodRef) {
    throw new Error('Set SUPABASE_DEV_PROJECT_REF and SUPABASE_PROD_PROJECT_REF to different Supabase project refs.')
  }

  const projectRef = appEnv === 'DEV' ? devRef : prodRef
  const supabaseUrl = `https://${projectRef}.supabase.co`
  if (env.VITE_SUPABASE_URL !== supabaseUrl && env.VITE_SUPABASE_URL !== `${supabaseUrl}/`) {
    throw new Error(`VITE_SUPABASE_URL must match the configured ${appEnv} Supabase project.`)
  }

  const supabaseKey = env.VITE_SUPABASE_ANON_KEY ?? ''
  if (!isPublicSupabaseKey(supabaseKey, projectRef)) {
    throw new Error('VITE_SUPABASE_ANON_KEY must be a Supabase publishable key or an anon key for this project.')
  }

  return {
    plugins: appEnv === 'DEV' ? [react(), devPagesAccess()] : [react()],
    envPrefix: [],
    define: {
      'import.meta.env.VITE_APP_ENV': JSON.stringify(appEnv),
      'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(supabaseUrl),
      'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify(supabaseKey),
    },
    build: {
      outDir: appEnv === 'DEV' ? 'dist-dev' : 'dist',
    },
  }
})
