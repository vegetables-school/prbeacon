import { createHash, createHmac } from 'node:crypto'

const versions = { ssl: '2019-12-05', dnspod: '2021-03-23' }
const hash = (value) => createHash('sha256').update(value).digest('hex')
const hmac = (key, value) => createHmac('sha256', key).update(value).digest()

export async function tencentCall(account, service, action, fields) {
  const host = service + '.tencentcloudapi.com'
  const body = JSON.stringify(fields)
  const now = Math.floor(Date.now() / 1000)
  const date = new Date(now * 1000).toISOString().slice(0, 10)
  const scope = date + '/' + service + '/tc3_request'
  const contentType = 'application/json; charset=utf-8'
  const signed = 'content-type;host;x-tc-action'
  const request = ['POST', '/', '', 'content-type:' + contentType + '\nhost:' + host + '\nx-tc-action:' + action.toLowerCase() + '\n', signed, hash(body)].join('\n')
  const input = ['TC3-HMAC-SHA256', now, scope, hash(request)].join('\n')
  const signingKey = hmac(hmac(hmac('TC3' + account.env.TENCENTCLOUD_SECRET_KEY, date), service), 'tc3_request')
  const signature = hmac(signingKey, input).toString('hex')
  const response = await fetch('https://' + host, {
    method: 'POST', body, signal: AbortSignal.timeout(15000), redirect: 'error',
    headers: {
      'Content-Type': contentType, 'X-TC-Action': action, 'X-TC-Timestamp': String(now), 'X-TC-Version': versions[service],
      Authorization: 'TC3-HMAC-SHA256 Credential=' + account.env.TENCENTCLOUD_SECRET_ID + '/' + scope +
        ', SignedHeaders=' + signed + ', Signature=' + signature,
    },
  })
  const { Response: result } = await response.json()
  if (!response.ok || !result || result.Error) {
    const code = result?.Error?.Code || response.status
    throw Object.assign(new Error('腾讯云 ' + service + ' ' + action + ' 失败（' + code + '）'), { code })
  }
  return result
}
