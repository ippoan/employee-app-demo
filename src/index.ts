/**
 * 一歩庵社員アプリのデモのサーバー。架空の会社として、アプリの約束事 第 1 版
 * (ippoan/AlcoholChecker の phone/docs/protocol-v1.md) を話す。Google Play の審査と、導入を考える会社に見せるため。
 *
 * 本物の会社のサーバーとは別の物で、つながらない。人の情報は受け取らず、名前と連絡先はどれも架空。
 * サポート (画面の共有) の行き先は入れない。どう違うかは README.md。
 * ★ コード・鍵・署名・札はログに出さない (observability は wrangler.toml で切ってある)
 */
import { readJson } from './body.ts'
import { base64, Keys, type Proof } from './crypto.ts'
import type { Session } from './session.ts'

export { Session } from './session.ts'

interface Env { DEMO_SECRET: string, START_LIMIT: RateLimit, SESSION: DurableObjectNamespace<Session>, ASSETS: Fetcher }

const OWNER = { name: '見本 太郎' }
/** 使われていない番号。総務省の 090 の指定の表は 090-1… から始まり、090-0… はどの会社にも割り当てられていない */
const CONTACTS = [
  { name: '見本 太郎', kana: 'ミホン タロウ', login_id: null, phones: ['09000000001'] },
  { name: '例示 花子', kana: 'レイジ ハナコ', login_id: null, phones: ['09000000002'] },
  { name: '試験 次郎', kana: 'シケン ジロウ', login_id: null, phones: ['09000000003', '09000000004'] },
]
const VIEWER_LIFE_S = 24 * 60 * 60
const MAX_BODY = 4096

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const empty = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })

/** 携帯が知らせる状態のうち、ページに出す物だけ */
function statusOf(value: unknown) {
  const s = (value ?? {}) as Record<string, unknown>
  const short = (v: unknown) => typeof v === 'string' && /^[\w.-]{1,32}$/.test(v)
  const flag = (v: unknown) => typeof v === 'boolean'
  if (!short(s.app) || !short(s.android) || !flag(s.can_control) || !flag(s.notifications)) return null
  if (![s.nfc, s.nearby].every(v => v === null || flag(v))) return null
  const { app, android, can_control, notifications, nfc, nearby } = s
  return { app, android, can_control, notifications, nfc, nearby }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const now = Math.floor(Date.now() / 1000)
    const route = `${request.method} ${url.pathname}`

    if (route === 'GET /.well-known/employee-phone.json') {
      const issuer = `https://${url.host}`
      return json({
        versions: [1],
        issuer,
        endpoints: {
          claim: `${issuer}/claim`,
          unregister: `${issuer}/unregister`,
          contacts: `${issuer}/contacts`,
          status: `${issuer}/status`,
        },
      })
    }

    const keys = new Keys(env.DEMO_SECRET)
    const session = (tenant: string) => env.SESSION.get(env.SESSION.idFromName(tenant))

    // --- ページの口 ---
    if (route === 'POST /demo/start') {
      // コード 1 つで Durable Object が 1 つ、24 時間残る。増やしすぎをここで止める
      const { success } = await env.START_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') ?? '' })
      if (!success) return empty(429)
      const { code, tenant } = await keys.newCode(now)
      return json({ code, viewer: await keys.newTicket(tenant, now + VIEWER_LIFE_S) })
    }
    if (route === 'GET /demo/state') {
      const tenant = await keys.openTicket(request.headers.get('Authorization')?.replace(/^Bearer /, '') ?? null, now)
      return tenant ? json(await session(tenant).state()) : empty(401)
    }

    // --- 携帯の口 ---
    if (request.method !== 'POST' || !['/claim', '/unregister', '/contacts', '/status'].includes(url.pathname)) return env.ASSETS.fetch(request)
    const body = await readJson(request.body, MAX_BODY) as (Proof & Record<string, unknown>) | null

    if (url.pathname === '/claim') {
      const label = typeof body?.label === 'string' ? body.label.trim() : ''
      if (label.length < 1 || [...label].length > 64 || /\p{Cc}/u.test(label)) return empty(400)
      const tenant = await keys.openCode(body?.code, now)
      const phone = tenant && await session(tenant).claim()
      return phone ? json({ tenant_id: tenant, phone_id: phone, key: base64(await keys.phoneKey(tenant, phone)) }) : empty(404)
    }

    const purpose = url.pathname === '/unregister' ? 'unregister' : url.pathname === '/status' ? 'status' : 'support'
    const proof = await keys.verifyProof(purpose, body, now)
    if (proof !== 'ok') return empty(proof === 'bad_request' ? 400 : purpose === 'unregister' ? 403 : 401)
    const { tenant_id: tenant, phone_id: phone } = body!
    if (purpose === 'unregister') {
      await session(tenant).remove(phone)
      return empty(204)
    }
    if (purpose === 'support') return await session(tenant).isActive(phone) ? json({ owner: OWNER, contacts: CONTACTS }) : empty(401)
    const status = statusOf(body!.status)
    if (!status) return empty(400)
    return empty(await session(tenant).saveStatus(phone, status) ? 204 : 401)
  },
} satisfies ExportedHandler<Env>
