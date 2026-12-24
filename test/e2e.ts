/** wrangler dev に、携帯の代わりにつないで流れを通す。node test/e2e.ts [http://127.0.0.1:8931] */
import assert from 'node:assert/strict'
// 最後に回数の制限を使い切るので、続けて流すときは 1 分あける
const BASE = process.argv[2] ?? 'http://127.0.0.1:8931'
const post = (path: string, body: unknown) => fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const guide = await (await fetch(`${BASE}/.well-known/employee-phone.json`)).json() as any
assert.deepEqual(guide.versions, [1])
assert.equal(guide.endpoints.claim, `${guide.issuer}/claim`)
assert.deepEqual(Object.keys(guide.endpoints).sort(), ['claim', 'contacts', 'status', 'unregister'], 'サポートの行き先は出さない')
assert.equal((await fetch(BASE)).status, 200)

const { code, viewer } = await (await post('/demo/start', {})).json() as any
const stateOf = (ticket: string) => fetch(`${BASE}/demo/state`, { headers: { Authorization: `Bearer ${ticket}` } })
const state = async () => (await stateOf(viewer)).json() as any
assert.equal((await stateOf('x')).status, 401)
assert.equal((await state()).registered, false)
assert.equal((await post('/claim', { code, label: ' ' })).status, 400)
assert.equal((await post('/claim', { code, label: 'a\nb' })).status, 400)
assert.equal((await post('/claim', { code, label: 'Pixel', pad: 'x'.repeat(5000) })).status, 400, '大きすぎる本文')
const got = await (await post('/claim', { code, label: 'Pixel' })).json() as any
assert.equal((await post('/claim', { code, label: 'Pixel' })).status, 404, 'コードは 1 回だけ')
assert.equal((await state()).registered, true)

const key = await crypto.subtle.importKey('raw', Buffer.from(got.key, 'base64'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
const mac = async (m: string) => Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(m))).toString('base64')
const id = { tenant_id: got.tenant_id, phone_id: got.phone_id }
const proof = async (purpose: string) => {
  const at = Math.floor(Date.now() / 1000)
  return { ...id, at, mac: await mac(`alc-phone-${purpose}-v1${got.tenant_id}${got.phone_id}${at}`) }
}

const contacts = await (await post('/contacts', await proof('support'))).json() as any
assert.equal(contacts.owner.name, '見本 太郎')
assert.equal(contacts.contacts.length, 3)
assert.equal((await post('/contacts', { ...await proof('support'), mac: 'AAAA' })).status, 401)

const status = { app: '0.1.40', android: '16', can_control: false, notifications: true, nfc: null, nearby: true }
assert.equal((await post('/status', { ...await proof('status'), status: { ...status, other: 'x' } })).status, 204)
assert.deepEqual((await state()).status, status)
assert.equal((await post('/status', { ...await proof('status'), status: { ...status, app: '<b>' } })).status, 400)

// 登録を消すと、次から断る。もう一度消しても 204。同じコードは使えない
const gone = { ...id, mac: await mac(`alc-phone-unregister-v1${got.tenant_id}${got.phone_id}`) }
assert.equal((await post('/unregister', { ...gone, mac: await mac('x') })).status, 403)
assert.equal((await post('/unregister', gone)).status, 204)
assert.equal((await post('/unregister', gone)).status, 204)
assert.equal((await post('/contacts', await proof('support'))).status, 401)
assert.equal((await post('/claim', { code, label: 'Pixel' })).status, 404)
assert.equal((await post('/status', { ...await proof('status'), status })).status, 401)
assert.deepEqual(await state(), { registered: false, removed: true, status: null })
// 登録のコードの出しすぎを止める
const starts: number[] = []
for (let i = 0; i < 25; i++) starts.push((await post('/demo/start', {})).status)
assert.ok(starts.includes(429), '回数の制限')

console.log('全部通った')
process.exit(0)
