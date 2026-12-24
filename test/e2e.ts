/**
 * wrangler dev に、携帯の代わりにつないで流れを通す。
 * 公開デモ: node test/e2e.ts [http://127.0.0.1:8931]
 * 審査:     REVIEW_PASS=… node test/e2e.ts <公開デモの住所> <審査の住所>
 */
import assert from 'node:assert/strict'
// 最後に回数の制限を使い切るので、続けて流すときは 1 分あける
const DEMO = process.argv[2] ?? 'http://127.0.0.1:8931'
const REVIEW = process.argv[3]
const BASE = REVIEW ?? DEMO
const pass = REVIEW ? process.env.REVIEW_PASS : undefined
if (REVIEW && !pass) throw new Error('REVIEW_PASS が要る')
const post = (path: string, body: unknown) => fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

/** fetch では送れない見出しを付けて、返事の番号だけを見る */
async function rawStatus(url: string, headers: Record<string, string>): Promise<number> {
  const { request } = await import(url.startsWith('https') ? 'node:https' : 'node:http')
  return new Promise((resolve, reject) => {
    const req = request(url, { headers }, (res: any) => { resolve(res.statusCode); res.destroy() })
    req.on('upgrade', (res: any, socket: any) => { resolve(res.statusCode); socket.destroy() })
    req.on('error', reject)
    req.end()
  })
}

const guide = await (await fetch(`${BASE}/.well-known/employee-phone.json`)).json() as any
assert.deepEqual(guide.versions, [1])
assert.equal(guide.endpoints.claim, `${guide.issuer}/claim`)
const top = await fetch(BASE)
assert.equal(top.status, 200)
if (REVIEW) {
  assert.deepEqual(Object.keys(guide.endpoints).sort(), ['claim', 'contacts', 'signaling', 'status', 'support_token', 'unregister'])
  assert.equal(new URL(guide.endpoints.signaling).host, new URL(guide.issuer).host)
  assert.equal(new URL(top.url).pathname, '/review')
  assert.match(await top.text(), /noindex/)
  assert.equal((await fetch(`${BASE}/review.js`)).status, 200)
  for (const path of ['/index.html', '/app.js']) assert.equal((await fetch(BASE + path)).status, 404, '公開デモのページは出さない')
  // 合言葉なし・違い
  assert.equal((await post('/demo/start', {})).status, 401)
  assert.equal((await post('/demo/start', { pass: `${pass}x` })).status, 401)
  assert.equal((await post('/review/watch', { number: '000000' })).status, 401)
}
else {
  assert.deepEqual(Object.keys(guide.endpoints).sort(), ['claim', 'contacts', 'status', 'unregister'], 'サポートの行き先は出さない')
  assert.match(await top.text(), /app\.js/)
  // 審査の物は、公開デモの住所には無い
  for (const path of ['/review', '/review.html', '/review.js', '/room/viewer?role=admin&token=x', '/support-token']) assert.equal((await fetch(BASE + path)).status, 404, path)
  for (const path of ['/support-token', '/review/number', '/review/watch']) assert.equal((await post(path, {})).status, 404, path)
  const upgrade = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'AAAAAAAAAAAAAAAAAAAAAA==' }
  assert.equal(await rawStatus(`${BASE}/room/viewer?role=admin&token=x`, upgrade), 404, '部屋')
}

const { code, viewer } = await (await post('/demo/start', { pass })).json() as any
const stateOf = (ticket: string) => fetch(`${BASE}/demo/state`, { headers: { Authorization: `Bearer ${ticket}` } })
const state = async () => (await stateOf(viewer)).json() as any
assert.equal((await stateOf('x')).status, 401)
assert.equal((await state()).registered, false)
const auth = { method: 'POST', headers: { Authorization: `Bearer ${viewer}` } }
if (REVIEW) {
  assert.equal((await fetch(`${BASE}/review/number`, auth)).status, 404, '登録の前に番号は出ない')
  // 公開デモと審査のコード・札は、互いに通らない
  const send = (base: string, body: unknown) => fetch(`${base}/claim`, { method: 'POST', body: JSON.stringify(body) })
  const demo = await (await fetch(`${DEMO}/demo/start`, { method: 'POST' })).json() as any
  assert.equal((await send(BASE, { code: demo.code, label: 'Pixel' })).status, 404)
  assert.equal((await send(DEMO, { code, label: 'Pixel' })).status, 404)
  assert.equal((await stateOf(demo.viewer)).status, 401)
  assert.equal((await fetch(`${DEMO}/demo/state`, { headers: { Authorization: `Bearer ${viewer}` } })).status, 401)
}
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

let roomClosed = async () => {}
if (REVIEW) {
  // 画面共有の部屋: 相手が入ったと両方に届き、決めた物だけが通る
  const { access_token } = await (await post('/support-token', await proof('support'))).json() as any
  const ws = BASE.replace('http', 'ws')
  const open = (url: string) => new Promise<{ ws: WebSocket, got: any[], closed: () => boolean }>((resolve, reject) => {
    const s = new WebSocket(url), messages: any[] = []
    s.onmessage = e => messages.push(JSON.parse(String(e.data)))
    s.onopen = () => resolve({ ws: s, got: messages, closed: () => s.readyState >= WebSocket.CLOSING })
    s.onerror = () => reject(new Error('入れない'))
  })
  const wait = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 50; i++) { if (ok()) return; await new Promise(r => setTimeout(r, 100)) }
    assert.fail(what)
  }
  const room = `screen-sys-${crypto.randomUUID()}`
  await assert.rejects(open(`${ws}/room/${room}?role=device&token=${viewer}`), '見る側の札で携帯にはなれない')
  await assert.rejects(open(`${ws}/room/viewer?role=admin&token=${access_token}`), '携帯の札で見る側にはなれない')
  await assert.rejects(open(`${ws}/room/viewer?role=admin&token=x`), 'でたらめな札')

  // 番号で、別のパソコンから見る
  const number = async () => (await (await fetch(`${BASE}/review/number`, auth)).json() as any).number
  const n = await number()
  assert.match(n, /^\d{6}$/)
  assert.equal(await number(), n, '何度聞いても同じ番号')
  assert.equal((await fetch(`${BASE}/review/number`, { method: 'POST' })).status, 401)
  assert.equal((await post('/review/watch', { pass, number: 'x' })).status, 400)
  assert.equal((await post('/review/watch', { pass, number: n === '000000' ? '000001' : '000000' })).status, 404)
  const watch = await post('/review/watch', { pass: ` ${pass!.toUpperCase().replaceAll('-', ' ')} `, number: n })
  assert.equal(watch.status, 200, '合言葉は、大文字や空白で打っても通る')
  const pc = (await watch.json() as any).viewer
  assert.equal((await (await stateOf(pc)).json() as any).registered, true)

  const first = await open(`${ws}/room/viewer?role=admin&token=${viewer}`)
  const page = await open(`${ws}/room/viewer?role=admin&token=${pc}`)
  await wait(() => first.closed(), '後から入ったページに替わる')
  assert.deepEqual(first.got, [{ type: 'replaced' }])
  const phone = await open(`${ws}/room/${room}?role=device&token=${access_token}`)
  await wait(() => page.got.length === 1 && phone.got.length === 1, 'peer_joined')
  assert.deepEqual([page.got[0], phone.got[0]], [{ type: 'peer_joined', role: 'device' }, { type: 'peer_joined', role: 'admin' }])
  phone.ws.send('{"type":"ping"}')
  phone.ws.send(JSON.stringify({ type: 'evil' }))
  phone.ws.send(JSON.stringify({ type: 'sdp_offer', sdp: 'S' }))
  await wait(() => page.got.length === 2 && phone.got.length === 2, 'sdp_offer と pong')
  assert.deepEqual([page.got[1], phone.got[1]], [{ type: 'sdp_offer', sdp: 'S' }, { type: 'pong' }])
  page.ws.send(JSON.stringify({ type: 'end_share' }))
  await wait(() => phone.got.length === 3, 'end_share')
  roomClosed = () => wait(() => page.closed() && phone.closed(), '部屋が閉じる')
}

// 登録を消すと、次から断る。もう一度消しても 204。同じコードは使えない
const gone = { ...id, mac: await mac(`alc-phone-unregister-v1${got.tenant_id}${got.phone_id}`) }
assert.equal((await post('/unregister', { ...gone, mac: await mac('x') })).status, 403)
assert.equal((await post('/unregister', gone)).status, 204)
assert.equal((await post('/unregister', gone)).status, 204)
await roomClosed()
if (REVIEW) assert.equal((await post('/support-token', await proof('support'))).status, 401)
assert.equal((await post('/contacts', await proof('support'))).status, 401)
assert.equal((await post('/claim', { code, label: 'Pixel' })).status, 404)
assert.equal((await post('/status', { ...await proof('status'), status })).status, 401)
assert.deepEqual(await state(), { registered: false, removed: true, status: null })
// 登録のコードの出しすぎを止める。審査では、合言葉の間違いも数える
const starts: number[] = []
for (let i = 0; i < 25; i++) starts.push((await post('/demo/start', {})).status)
assert.ok(starts.includes(429), '回数の制限')

console.log('全部通った')
process.exit(0)
