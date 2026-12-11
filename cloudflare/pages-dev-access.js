const passwordPattern = /^[\x21-\x7e]{24,}$/
const encoder = new TextEncoder()
const privateCache = 'private, no-store'

async function isAuthorized(request, password) {
  const credentials = request.headers.get('Authorization')?.match(/^Basic ([A-Za-z0-9+/]+={0,2})$/i)
  if (!credentials) {
    return false
  }

  const expected = btoa(`dev:${password}`)
  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(credentials[1])),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ])

  return crypto.subtle.timingSafeEqual(providedDigest, expectedDigest)
}

export default {
  async fetch(request, env) {
    const password = env.MANIMANI_DEV_ACCESS_PASSWORD ?? ''
    if (!passwordPattern.test(password)) {
      return new Response('開発環境の認証設定を準備中です。', {
        status: 503,
        headers: { 'Cache-Control': privateCache },
      })
    }

    if (!(await isAuthorized(request, password))) {
      return new Response('開発環境のパスワードを入力してください。', {
        status: 401,
        headers: {
          'Cache-Control': privateCache,
          'WWW-Authenticate': 'Basic realm="Manimani DEV", charset="UTF-8"',
        },
      })
    }

    const requestHeaders = new Headers(request.headers)
    requestHeaders.delete('Authorization')
    const asset = await env.ASSETS.fetch(new Request(request, { headers: requestHeaders }))
    const responseHeaders = new Headers(asset.headers)
    responseHeaders.set('Cache-Control', privateCache)
    return new Response(asset.body, {
      status: asset.status,
      statusText: asset.statusText,
      headers: responseHeaders,
    })
  },
}
