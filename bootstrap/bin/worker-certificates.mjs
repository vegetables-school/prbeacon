// Certificate IDs in Workers are UUIDs. The SSL API also uses compact IDs.
function normalized(value) {
  return typeof value === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)
    ? value.replaceAll('-', '').toLowerCase() : null
}

function usesCertificate(pack, value) {
  const cert = normalized(value)
  return cert && (normalized(pack.id) === cert || pack.certificates?.some(item => normalized(item.id) === cert))
}

export function workerCertificates(zone, request) {
  const base = 'zones/' + zone + '/ssl/certificate_packs'
  const inventory = async () => {
    const packs = []
    for (let page = 1; ; page++) {
      const batch = await request(base + '?status=all&deploy=production&per_page=50&page=' + page)
      if (!Array.isArray(batch) || page > 100 || batch.some(p => packs.some(other => p.id === other.id))) {
        throw new Error('证书清单分页异常。')
      }
      packs.push(...batch)
      if (batch.length < 50) break
    }
    if (packs.some(p => !normalized(p.id) || !Array.isArray(p.hosts))) {
      throw new Error('证书清单无效。')
    }
    return packs
  }
  return {
    async report(domains, released) {
      const packs = await inventory()
      const quota = (await request(base + '/quota'))?.advanced
      if (![quota?.used, quota?.allocated].every(Number.isSafeInteger)) throw new Error('无法确认高级证书配额。')
      return {
        quota,
        // Informational only. A match does not establish exclusive ownership.
        candidates: released.filter(({ host, cert }) =>
          !domains.some(d => d.hostname === host || d.hostname.endsWith('.' + host)) &&
          packs.some(p => p.type === 'advanced' && p.hosts.includes(host) && usesCertificate(p, cert) &&
            !domains.some(d => usesCertificate(p, d.cert_id)))
        ).map(row => row.host),
        packs: packs.map(pack => ({
          type: pack.type, status: pack.status, hosts: pack.hosts,
          workers: domains.filter(d => normalized(d.cert_id) && usesCertificate(pack, d.cert_id))
            .map(d => ({ host: d.hostname, service: d.service })),
        })),
      }
    },
  }
}
