/**
 * 一歩庵社員アプリのデモのサーバー。架空の会社として、アプリの約束事 第 1 版
 * (ippoan/AlcoholChecker の phone/docs/protocol-v1.md) を話す。Google Play の審査と、導入を考える会社に見せるため。
 *
 * 本物の会社のサーバーとは別の物で、つながらない。人の情報は受け取らず、名前と連絡先はどれも架空。
 * 住所は 2 つ。公開デモ (だれでも使える) には、サポート (画面の共有) の行き先を入れない。
 * 審査の住所 (REVIEW_HOST) は、合言葉を知っている人だけが使え、画面の共有まで試せる。どう違うかは README.md。
 * ★ コード・鍵・署名・札はログに出さない (observability は wrangler.toml で切ってある)
 */
import { readJson } from './body.ts'
import { base64, Keys, type Proof } from './crypto.ts'
import { sendNotice } from './notice.ts'
import type { Session } from './session.ts'

export { Session } from './session.ts'

interface Env {
  DEMO_SECRET: string
  /** 審査の合言葉。無い・短いときは、審査の口を全部閉じる */
  REVIEW_PASS?: string
  /** 審査の合言葉が入った知らせ。どれか無ければ送らない */
  NOTICE_EMAIL?: SendEmail
  NOTIFY_FROM?: string
  NOTIFY_TO?: string
  START_LIMIT: RateLimit
  SESSION: DurableObjectNamespace<Session>
  ASSETS: Fetcher
}

const REVIEW_HOST = 'employee-review.ippoan.org'

const OWNER = { name: '見本 太郎' }
/** 使われていない番号。総務省の 090 の指定の表は 090-1… から始まり、090-0… はどの会社にも割り当てられていない */
const CONTACTS = [
  { name: '見本 太郎', kana: 'ミホン タロウ', login_id: null, phones: ['09000000001'] },
  { name: '例示 花子', kana: 'レイジ ハナコ', login_id: null, phones: ['09000000002'] },
  { name: '試験 次郎', kana: 'シケン ジロウ', login_id: null, phones: ['09000000003', '09000000004'] },
]
const VIEWER_LIFE_S = 24 * 60 * 60
const TOKEN_LIFE_S = 3600
const MAX_BODY = 4096
const PHONE_PATHS = ['/claim', '/unregister', '/contacts', '/status']
const REVIEW_PAGES = ['/review', '/review.html', '/review.js']
const ROOM = /^\/room\/(viewer|screen-sys-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/
/** 公開デモでは、無い物として扱う */
const REVIEW_ONLY = /^\/(?:review|room|support-token)(?![a-z-])/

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

/** でたらめな 6 けた。偏りが出る端の値は引き直す */
function randomNumber(): string {
  const limit = 2 ** 32 - 2 ** 32 % 1_000_000
  for (;;) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0]!
    if (n < limit) return String(n % 1_000_000).padStart(6, '0')
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const now = Math.floor(Date.now() / 1000)
    const route = `${request.method} ${url.pathname}`

    const review = url.hostname === REVIEW_HOST
    if (!review && REVIEW_ONLY.test(url.pathname)) return empty(404)
    const keys = review ? await Keys.forReview(env.DEMO_SECRET, env.REVIEW_PASS) : new Keys(env.DEMO_SECRET)
    if (!keys) return empty(503)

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
          ...review && { support_token: `${issuer}/support-token`, signaling: `wss://${url.host}` },
        },
      })
    }

    const object = (name: string) => env.SESSION.get(env.SESSION.idFromName(name))
    const session = (tenant: string) => object(review ? `review/${tenant}` : tenant)
    const bearer = () => keys.openTicket('viewer', request.headers.get('Authorization')?.replace(/^Bearer /, '') ?? null, now)
    /** 接続元ごとの回数。合言葉の間違いも数えるよう、合言葉より先に通す */
    const limited = async () => !(await env.START_LIMIT.limit({ key: `${review ? 'review:' : ''}${request.headers.get('CF-Connecting-IP') ?? ''}` })).success
    /** 合言葉が合ったことを知らせる。応答を待たせない */
    const notice = (place: string) => ctx.waitUntil(sendNotice(env, request, place, async () =>
      object(await keys.noticeSlot(request.headers.get('CF-Connecting-IP') ?? '')).firstNotice()))

    // --- ページの口 ---
    if (route === 'POST /demo/start') {
      // コード 1 つで Durable Object が 1 つ、24 時間残る。増やしすぎをここで止める
      if (await limited()) return empty(429)
      if (review && !await keys.isReviewPass(env.DEMO_SECRET, (await readJson(request.body, MAX_BODY) as { pass?: unknown } | null)?.pass)) return empty(401)
      if (review) notice('登録のページ')
      const { code, tenant } = await keys.newCode(now)
      return json({ code, viewer: await keys.newTicket('viewer', tenant, now + VIEWER_LIFE_S) })
    }
    if (route === 'GET /demo/state') {
      const tenant = await bearer()
      return tenant ? json(await session(tenant).state()) : empty(401)
    }

    if (review) {
      // 携帯で登録したページに出す、パソコンで見るための番号
      if (route === 'POST /review/number') {
        const tenant = await bearer()
        if (!tenant) return empty(401)
        if (!await session(tenant).isRegistered()) return empty(404)
        const known = await session(tenant).number()
        if (known) return json({ number: known })
        for (let i = 0; i < 10; i++) {
          const number = randomNumber()
          if (await object(await keys.numberSlot(number)).reserve(tenant)) return json({ number: await session(tenant).setNumber(number) })
        }
        return empty(503)
      }
      // 番号で見る
      if (route === 'POST /review/watch') {
        if (await limited()) return empty(429)
        const input = await readJson(request.body, MAX_BODY) as { pass?: unknown, number?: unknown } | null
        if (!await keys.isReviewPass(env.DEMO_SECRET, input?.pass)) return empty(401)
        notice('番号で見るページ')
        if (typeof input?.number !== 'string' || !/^\d{6}$/.test(input.number)) return empty(400)
        const tenant = await object(await keys.numberSlot(input.number)).reserved()
        if (!tenant || !await session(tenant).isRegistered()) return empty(404)
        return json({ viewer: await keys.newTicket('viewer', tenant, now + VIEWER_LIFE_S) })
      }
      // 画面の共有の部屋
      const room = ROOM.exec(url.pathname)
      if (room && request.headers.get('Upgrade') === 'websocket') {
        const role = room[1] === 'viewer' ? 'admin' : 'device'
        if (url.searchParams.get('role') !== role) return empty(400)
        const tenant = await keys.openTicket(role === 'admin' ? 'viewer' : 'device', url.searchParams.get('token'), now)
        return tenant ? session(tenant).fetch(request) : empty(401)
      }
      if (request.method === 'GET' && url.pathname === '/') return Response.redirect(`${url.origin}/review`, 302)
    }

    // --- 携帯の口 ---
    const phonePath = PHONE_PATHS.includes(url.pathname) || (review && url.pathname === '/support-token')
    if (request.method !== 'POST' || !phonePath) {
      return review && !REVIEW_PAGES.includes(url.pathname) ? empty(404) : env.ASSETS.fetch(request)
    }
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
    if (purpose === 'support') {
      if (!await session(tenant).isActive(phone)) return empty(401)
      if (url.pathname === '/contacts') return json({ owner: OWNER, contacts: CONTACTS })
      return json({ access_token: await keys.newTicket('device', tenant, now + TOKEN_LIFE_S), expires_in: TOKEN_LIFE_S })
    }
    const status = statusOf(body!.status)
    if (!status) return empty(400)
    return empty(await session(tenant).saveStatus(phone, status) ? 204 : 401)
  },
} satisfies ExportedHandler<Env>
