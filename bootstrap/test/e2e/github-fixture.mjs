// Injected only into the test supervisor and inherited by its admin child.
const originalFetch = globalThis.fetch
const github = new Set(['github.com', 'api.github.com', 'ghcr.io'])
globalThis.fetch = (resource, options) => {
  const url = new URL(resource)
  if (!github.has(url.hostname)) return originalFetch(resource, options)
  return originalFetch(process.env.FIXTURE_GITHUB_ORIGIN + url.pathname + url.search, options)
}
