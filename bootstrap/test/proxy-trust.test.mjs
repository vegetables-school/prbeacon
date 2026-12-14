import assert from 'node:assert/strict'
import test from 'node:test'
import { trustedProxyDirective } from '../bin/proxy-trust.mjs'

test('Tunnel refuses missing trust and accepts only individual proxy addresses', () => {
  assert.equal(trustedProxyDirective(''), '')
  assert.throws(() => trustedProxyDirective('', true), /必须配置/)
  for (const value of ['172.20.0.1', '127.0.0.1/32', '::1/128']) {
    assert.equal(trustedProxyDirective('trusted_proxies static ' + value, true), 'trusted_proxies static ' + value)
  }
  for (const value of ['0.0.0.0/0', '::/0', '172.16.0.0/12', '172.20.0.0/24', 'private_ranges', 'proxy.example.test', '127.0.0.1/']) {
    assert.throws(() => trustedProxyDirective('trusted_proxies static ' + value, true))
  }
})

test('trust configuration cannot inject Caddy directives or enable blanket trust', () => {
  for (const value of ['trusted_proxies static 127.0.0.1\nadmin :2019', 'trusted_proxies static {env.SECRET}',
    'trusted_proxies static 0.0.0.0/0', 'trusted_proxies static ::/0', 'trusted_proxies private_ranges']) {
    assert.throws(() => trustedProxyDirective(value))
  }
})
