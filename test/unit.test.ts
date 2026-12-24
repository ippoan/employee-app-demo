import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readJson } from '../src/body.ts'
import { base64, Keys, normalizePass } from '../src/crypto.ts'
import { firstNotice, noticeText, sendNotice } from '../src/notice.ts'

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
  const ticket = await keys.newTicket('viewer', T, NOW + 10)
  assert.equal(await keys.openTicket('viewer', ticket, NOW + 10), T)
  assert.equal(await keys.openTicket('viewer', ticket, NOW + 11), null)
  for (const bad of [null, '', 'a.b.c', ticket.replace(T, P)]) assert.equal(await keys.openTicket('viewer', bad, NOW), null)
  assert.equal(await keys.openTicket('device', ticket, NOW), null, '見る側の札で携帯にはなれない')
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

// --- 審査 ---
const SECRET = 'x'.repeat(32), PASS = 'test-only-words-not-real', OTHER = 'test-only-words-replaced'
const review = async (pass = PASS) => (await Keys.forReview(SECRET, pass))!

test('合言葉をそろえる', () => {
  for (const input of [PASS, ` ${PASS}\n`, 'Test-only-WORDS-not-real', 'Test only  words not\u3000real', 'test - only - words - not - real']) assert.equal(normalizePass(input), PASS)
  assert.notEqual(normalizePass('testonlywordsnotreal'), PASS)
})

test('合言葉は、そろえた後で同じときだけ通る', async () => {
  const keys = await review()
  for (const ok of [PASS, 'Test only words not real ']) assert.equal(await keys.isReviewPass(SECRET, ok), true)
  for (const bad of [undefined, null, 1, {}, [PASS], '', PASS.slice(0, -1), `${PASS}x`, OTHER]) assert.equal(await keys.isReviewPass(SECRET, bad), false)
  // 設定の側も同じそろえ方を通る
  assert.equal(await (await review(' Test only words not real\n')).isReviewPass(SECRET, PASS), true)
})

test('合言葉が無い・そろえた後で 20 文字未満なら、審査の鍵を作らない', async () => {
  for (const bad of [undefined, '', 'a'.repeat(19), ` ${'a'.repeat(19)} `, ' '.repeat(40)]) assert.equal(await Keys.forReview(SECRET, bad), null)
  assert.ok(await Keys.forReview(SECRET, 'a'.repeat(20)))
  assert.equal(await Keys.forReview('short', PASS), null)
})

/** `from` が出したコード・札・携帯の鍵・番号が、`to` で 1 つも通らない */
async function separate(from: Keys, to: Keys) {
  const { code, tenant } = await from.newCode(NOW)
  assert.equal(await from.openCode(code, NOW), tenant)
  assert.equal(await to.openCode(code, NOW), null)
  for (const role of ['viewer', 'device'] as const) {
    const ticket = await from.newTicket(role, tenant, NOW + 10)
    assert.equal(await from.openTicket(role, ticket, NOW), tenant)
    assert.equal(await to.openTicket(role, ticket, NOW), null)
  }
  const k = await crypto.subtle.importKey('raw', await from.phoneKey(T, P), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const proof = { tenant_id: T, phone_id: P, at: NOW, mac: base64(new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`alc-phone-support-v1${T}${P}${NOW}`)))) }
  assert.equal(await from.verifyProof('support', proof, NOW), 'ok')
  assert.equal(await to.verifyProof('support', proof, NOW), 'unauthorized')
  assert.notEqual(await from.numberSlot('123456'), await to.numberSlot('123456'))
}

test('合言葉を替えると、前の合言葉での登録・札・コード・番号は使えない', async () => separate(await review(), await review(OTHER)))
test('公開デモと審査の登録・札・コードは、互いに通らない', async () => {
  await separate(keys, await review())
  await separate(await review(), keys)
})

// --- 合言葉が入った知らせ ---
const IP = '203.0.113.77'
const visit = (agent = 'Mozilla/5.0 Chrome/155') => Object.assign(
  new Request('https://employee-review.ippoan.org/demo/start', { method: 'POST', headers: { 'User-Agent': agent, 'CF-Connecting-IP': IP, Authorization: 'Bearer TICKET' }, body: JSON.stringify({ pass: PASS, number: '123456' }) }),
  { cf: { country: 'JP', city: 'Fukuoka', asOrganization: 'Example\nNet', clientTcpRtt: 5 } })
const store = () => {
  const map = new Map<string, unknown>(), alarms: number[] = []
  return { alarms, storage: { get: async (k: string) => map.get(k), put: async (k: string, v: unknown) => { map.set(k, v) }, setAlarm: async (at: number) => { alarms.push(at) } } as never }
}

test('知らせの本文は決めた物だけで、合言葉・札・番号・IP は入らない', () => {
  const body = noticeText(visit(), '登録のページ', new Date('2026-12-24T15:30:00Z'))
  assert.equal(body, `時刻: 2026/12/25 0:30:00 (日本時間)
入った所: 登録のページ
国: JP
都市: Fukuoka
回線の会社: ExampleNet
ブラウザ: Mozilla/5.0 Chrome/155

同じ接続元からは、30 分に 1 通だけ送ります。`)
  for (const secret of [PASS, IP, 'TICKET', '123456']) assert.ok(!body.includes(secret))
})

test('ブラウザの名前は 200 文字までで、制御文字を除く。無い物は不明', () => {
  const agent = (request: Request) => /^ブラウザ: (.*)$/m.exec(noticeText(request, 'x', new Date()))![1]
  assert.equal(agent(visit('a'.repeat(500))), 'a'.repeat(200))
  assert.equal(agent(visit('a\tb\x7fc\x85d')), 'abcd')
  const bare = noticeText(new Request('https://example.com'), 'x', new Date())
  assert.match(bare, /国: 不明\n都市: 不明\n回線の会社: 不明\nブラウザ: 不明/)
})

test('同じ接続元の 2 回目は送らない', async () => {
  const sent: any[] = [], { storage, alarms } = store()
  const env = { NOTICE_EMAIL: { send: async (m: unknown) => { sent.push(m) } } as never, NOTIFY_FROM: 'from@example.com', NOTIFY_TO: 'to@example.com' }
  for (let i = 0; i < 3; i++) await sendNotice(env, visit(), '登録のページ', () => firstNotice(storage))
  assert.equal(sent.length, 1)
  assert.deepEqual([sent[0].from, sent[0].to], ['from@example.com', 'to@example.com'])
  assert.equal(alarms.length, 1)
  assert.ok(Math.abs(alarms[0]! - Date.now() - 30 * 60 * 1000) < 5000, '30 分で消す')
  await sendNotice(env, visit(), '登録のページ', () => firstNotice(store().storage))
  assert.equal(sent.length, 2, '別の接続元')
})

test('知らせは、足りない物があれば何もせず、失敗しても外に出さない', async () => {
  const fail = async (): Promise<never> => { throw new Error('x') }
  const env = { NOTICE_EMAIL: { send: fail } as never, NOTIFY_FROM: 'from@example.com', NOTIFY_TO: 'to@example.com' }
  for (const missing of [{ NOTICE_EMAIL: undefined }, { NOTIFY_FROM: undefined }, { NOTIFY_TO: undefined }]) {
    await sendNotice({ ...env, ...missing }, visit(), 'x', async () => assert.fail('数えない'))
  }
  await sendNotice(env, visit(), 'x', async () => true)
  await sendNotice(env, visit(), 'x', fail)
})

test('接続元の置き場の名前は、IP ごとに違い、IP を含まない', async () => {
  const keys = await review()
  const slot = await keys.noticeSlot(IP)
  assert.match(slot, /^review-notice\/[A-Za-z0-9_-]{43}$/)
  assert.equal(await keys.noticeSlot(IP), slot)
  assert.notEqual(await keys.noticeSlot('203.0.113.78'), slot)
})
