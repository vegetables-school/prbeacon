// Certificate IDs in Workers are UUIDs. The SSL API also uses compact IDs.
// Never construct a DELETE URL from a Worker ID or a hostname.
function normalized(value) {
  return typeof value === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)
    ? value.replaceAll('-', '').toLowerCase() : null
}

function sameNames(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && expected.every(name => actual.includes(name))
}

export function usesCertificate(pack, value) {
  const cert = normalized(value)
  if (!cert) return true // Missing references cannot establish exclusivity.
  return normalized(pack.id) === cert || pack.certificates?.some(item => normalized(item.id) === cert)
}

function dedicated(pack, host, zone, domain) {
  if (!normalized(pack.id) || pack.type !== 'advanced' || pack.status !== 'active') return false
  if (!sameNames(pack.hosts, [host]) && !sameNames(pack.hosts, [domain, host, '*.' + host])) return false
  return Array.isArray(pack.certificates) && pack.certificates.length > 0 &&
    pack.certificates.every(item => item.zone_id === zone && normalized(item.id) &&
      item.status === 'active' && sameNames(item.hosts, pack.hosts))
}

export function workerCertificates({ zone, domain }, request, clock) {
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
    async report(domains) {
      const packs = await inventory()
      const quota = (await request(base + '/quota'))?.advanced
      if (![quota?.used, quota?.allocated].every(Number.isSafeInteger)) throw new Error('无法确认高级证书配额。')
      return {
        quota,
        packs: packs.map(pack => ({
          type: pack.type, status: pack.status, hosts: pack.hosts,
          workers: domains.filter(d => normalized(d.cert_id) && usesCertificate(pack, d.cert_id))
            .map(d => ({ host: d.hostname, service: d.service })),
        })),
      }
    },
    // A pre-existing pack may be independently managed, even for the same hostname.
    async vacant(host) {
      return !(await inventory()).some(p => p.hosts.includes(host) || p.hosts.includes('*.' + host))
    },
    async candidate(host, workerCert) {
      const cert = normalized(workerCert)
      if (!cert) return
      const packs = await inventory()
      const found = packs.filter(p => usesCertificate(p, cert))
      if (found.length !== 1 || !dedicated(found[0], host, zone, domain)) return
      const pack = found[0]
      // Workers commonly include the apex and a wildcard below the hostname.
      // Never rely on that pack as the only remaining apex coverage.
      if (pack.hosts.includes(domain) && !packs.some(p => p.type === 'universal' &&
        p.status === 'active' && p.hosts.includes(domain) && p.certificates?.some(c =>
          c.zone_id === zone && c.status === 'active' && c.hosts?.includes(domain) &&
          Date.parse(c.expires_on) > clock()))) return
      if (packs.some(p => p !== pack && (p.hosts.includes(host) || p.hosts.includes('*.' + host)))) return
      return pack
    },
    async remove(pack, host, workerCert) {
      const path = base + '/' + pack.id
      const live = await request(path)
      if (live?.id !== pack.id || !dedicated(live, host, zone, domain) ||
          !sameNames(live.hosts, pack.hosts) ||
          !sameNames(live.certificates.map(c => c.id), pack.certificates.map(c => c.id)) ||
          !usesCertificate(live, workerCert)) return false
      await request(path, 'DELETE')
      return true
    },
  }
}
