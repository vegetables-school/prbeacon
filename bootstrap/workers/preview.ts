// One Worker for all exact Custom Domains. No upload, admin or arbitrary upstream.
type Env = { ROOT_DOMAIN: string, ORIGIN_SECRET: string }
const probe = '/.well-known/prbeacon-edge'
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const host = url.hostname
    const [address, group, ...root] = host.split('.')
    const direct = host === address + '.' + env.ROOT_DOMAIN
    if (url.protocol !== 'https:' || !label.test(address) || (!direct && (!label.test(group || '') || root.join('.') !== env.ROOT_DOMAIN)) ||
        ['admin', 'login', 'preview', 'upload', 'api', 'www', 'prbeacon-origin'].includes(direct ? address : group)) return new Response(null, { status: 404 })
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
    const ip = request.headers.get('CF-Connecting-IP')
    if (!ip || !/^[a-f0-9]{64}$/.test(env.ORIGIN_SECRET || '')) return new Response(null, { status: 503 })
    const headers = new Headers({
      'X-Prbeacon-Host': host, 'X-Prbeacon-Key': env.ORIGIN_SECRET, 'X-Real-IP': ip,
    })
    for (const field of ['accept', 'range', 'if-none-match', 'if-modified-since', 'service-worker']) {
      const value = request.headers.get(field)
      if (value) headers.set(field, value)
    }
    url.hostname = 'prbeacon-origin.' + env.ROOT_DOMAIN
    url.port = ''
    const res = await fetch(url, { method: request.method, headers, redirect: 'manual', cache: 'no-store' })
    if (url.pathname === probe) {
      const ok = res.status === 204 && res.headers.get('x-prbeacon-edge') === 'preview' &&
        res.headers.get('x-prbeacon-client-ip') === ip && res.headers.get('x-prbeacon-host') === host
      return new Response(null, { status: ok ? 204 : 502, headers: ok ? { 'X-Prbeacon-Worker': host } : {} })
    }
    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const location = res.headers.get('location')
      if (!location) return new Response(null, { status: 502 })
      const target = new URL(location, url)
      if (target.origin !== url.origin) return new Response(null, { status: 502 })
      target.hostname = host
      return Response.redirect(target.href, res.status)
    }
    return res
  },
}
