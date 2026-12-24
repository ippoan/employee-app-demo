import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readJson } from '../src/body.ts'
import { base64, Keys } from '../src/crypto.ts'

const keys = new Keys('x'.repeat(32))
const NOW = 1_800_000_000
const T = '11111111-1111-1111-1111-111111111111', P = '22222222-2222-2222-2222-222222222222'
const mac = async (message: string) => {
  const k = await crypto.subtle.importKey('raw', await keys.phoneKey(T, P), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return base64(new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(message))))
}

test('コードは 43 文字で、10 分だけ・書き換えられていないときだけ開く', async () => {
  const { code, tenant } = await keys.newCode(NOW)
  assert.match(code, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(await keys.openCode(code, NOW + 600), tenant)
  assert.equal(await keys.openCode(code, NOW + 601), null)
  assert.equal(await keys.openCode((code[0] === 'A' ? 'B' : 'A') + code.slice(1), NOW), null)
  assert.equal(await new Keys('y'.repeat(32)).openCode(code, NOW), null)
  for (const bad of [undefined, '', code + 'A', 'A'.repeat(43)]) assert.equal(await keys.openCode(bad, NOW), null)
})

test('証明は、用途・時刻・携帯のどれが違っても通らない', async () => {
  const body = { tenant_id: T, phone_id: P, at: NOW, mac: await mac(`alc-phone-support-v1${T}${P}${NOW}`) }
  assert.equal(await keys.verifyProof('support', body, NOW + 300), 'ok')
  assert.equal(await keys.verifyProof('support', body, NOW + 301), 'unauthorized')
  assert.equal(await keys.verifyProof('status', body, NOW), 'unauthorized')
  assert.equal(await keys.verifyProof('support', { ...body, at: NOW + 1 }, NOW), 'unauthorized')
  assert.equal(await keys.verifyProof('support', { ...body, phone_id: T }, NOW), 'unauthorized')
  assert.equal(await keys.verifyProof('support', { ...body, mac: '' }, NOW), 'unauthorized')
  for (const bad of [null, {}, { ...body, at: '1' }, { ...body, tenant_id: 'x' }]) assert.equal(await keys.verifyProof('support', bad, NOW), 'bad_request')
  assert.equal(await keys.verifyProof('unregister', { tenant_id: T, phone_id: P, mac: await mac(`alc-phone-unregister-v1${T}${P}`) }, NOW), 'ok')
})

test('札は、書き換えられておらず期限内のときだけ開く', async () => {
  const ticket = await keys.newTicket(T, NOW + 10)
  assert.equal(await keys.openTicket(ticket, NOW + 10), T)
  assert.equal(await keys.openTicket(ticket, NOW + 11), null)
  for (const bad of [null, '', 'a.b.c', ticket.replace(T, P)]) assert.equal(await keys.openTicket(bad, NOW), null)
})

test('秘密が短ければ動かさない', () => assert.throws(() => new Keys('short')))

test('本文は、長さの申告が無くても上限で止める', async () => {
  const stream = (...parts: string[]) => new Blob(parts).stream() as ReadableStream<Uint8Array>
  assert.deepEqual(await readJson(stream('{"a":"あ"}'), 11), { a: 'あ' })
  assert.equal(await readJson(stream('{"a":"あ"}'), 10), null)
  assert.equal(await readJson(stream('{'), 10), null)
  assert.equal(await readJson(null, 10), null)
  let pulled = 0
  const endless = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(1000)) } })
  assert.equal(await readJson(endless, 4096), null)
  assert.ok(pulled < 10, '上限を超えたら読むのをやめる')
})
