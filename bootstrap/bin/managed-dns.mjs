import { Resolver } from 'node:dns/promises'
import { isIP } from 'node:net'

import { certificateNames, hostname } from './config.mjs'
import { tencentCall } from './tencent-api.mjs'

const interferingTypes = new Set(['A', 'AAAA', 'CNAME', 'NS', 'HTTPS', 'SVCB', '显性URL', '隐性URL'])
const missingCodes = new Set(['ENOTFOUND', 'ENODATA'])
const publicResolvers = ['119.29.29.29', '223.5.5.5']

export function dnsPlan(config, env, ipv4) {
  const zone = hostname(env.PREVIEW_ROOT_DOMAIN)
  if (isIP(ipv4) !== 4) throw new Error('请先在服务器设置预览服务公网 IPv4')
  const hosts = certificateNames(config, env)
  const previewZone = hostname(env.PREVIEW_PUBLIC_ROOT_DOMAIN || zone)
  if (!hosts[0].endsWith('.' + zone) || !hosts[1].endsWith('.' + previewZone)) {
    throw new Error('上传和预览地址必须分别位于已填写的根域名下')
  }
  return previewZone === zone ? { zone, hosts, ipv4 } : { zone, previewZone, hosts, ipv4 }
}

async function exactRecords(request, zone, name) {
  try {
    const { RecordList, RecordCountInfo } = await request('DescribeRecordList', {
      Domain: zone, SubDomain: name, Limit: 3000, ErrorOnEmpty: 'no',
    })
    if (!RecordList && RecordCountInfo?.ListCount === 0) return []
    if (!Array.isArray(RecordList) || RecordCountInfo?.ListCount > RecordList.length) {
      throw new Error('无法读取完整的 DNSPod 记录：' + name + '.' + zone)
    }
    return RecordList.filter((record) => record.Name === name && interferingTypes.has(record.Type))
  } catch (error) {
    if (error.code === 'ResourceNotFound.NoDataOfRecord') return []
    throw error
  }
}

export async function configureDns(plan, account, request = (action, fields) => tencentCall(account, 'dnspod', action, fields)) {
  const missing = []
  // Inspect every name before performing any write.
  for (const host of plan.hosts) {
    const zone = host.startsWith('*.') ? (plan.previewZone || plan.zone) : plan.zone
    const name = host.slice(0, -(zone.length + 1))
    const records = await exactRecords(request, zone, name)
    if (records.some((record) => record.Type !== 'A' || record.Value !== plan.ipv4 || record.Status !== 'ENABLE')) {
      throw new Error('DNS 记录冲突：' + host + '。请检查已有记录，再重新配置。')
    }
    if (!records.some((record) => record.LineId === '0' || record.Line === '默认')) missing.push({ zone, name })
  }
  for (const { zone, name } of missing) {
    await request('CreateRecord', {
      Domain: zone, SubDomain: name, RecordType: 'A', RecordLine: '默认', Value: plan.ipv4,
    })
  }
}

async function resolvePublic(name, server) {
  const resolver = new Resolver({ timeout: 2500, tries: 2 })
  resolver.setServers([server])
  const query = async (type) => {
    try {
      return await resolver.resolve(name, type)
    } catch (error) {
      if (missingCodes.has(error.code)) return []
      throw new Error('无法验证公网 DNS：' + name + '（' + server + '，' + error.code + '）')
    }
  }
  const [ipv4, ipv6, aliases] = await Promise.all([query('A'), query('AAAA'), query('CNAME')])
  return { ipv4, ipv6, aliases }
}

export async function verifyPublicDns(plan, resolve = resolvePublic) {
  const waiting = []
  for (const host of plan.hosts) {
    const probe = host.replace(/^\*\./, 'pr-0.')
    const results = await Promise.all(publicResolvers.map((server) => resolve(probe, server)))
    if (results.some(({ ipv4, ipv6, aliases }) => ipv6.length || aliases.length || ipv4.some((ip) => ip !== plan.ipv4))) {
      throw new Error('公网 DNS 指向冲突：' + probe + '。预期 IPv4 ' + plan.ipv4 + '。')
    }
    if (results.some(({ ipv4 }) => !ipv4.includes(plan.ipv4))) waiting.push(host)
  }
  return waiting
}
