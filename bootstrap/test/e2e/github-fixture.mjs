// Injected only into the test supervisor and inherited by its admin child.
const originalFetch = globalThis.fetch
const fixtureHosts = new Set(['api.github.com', 'ghcr.io', 'example.cloudflareaccess.com'])
globalThis.fetch = (resource, options) => {
  const url = new URL(resource)
  if (!fixtureHosts.has(url.hostname)) return originalFetch(resource, options)
  return originalFetch(process.env.FIXTURE_GITHUB_ORIGIN + url.pathname + url.search, options)
}
