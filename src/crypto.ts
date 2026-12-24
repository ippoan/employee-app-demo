/**
 * 鍵・コード・署名。どれも秘密 (公開デモは DEMO_SECRET、審査は DEMO_SECRET と REVIEW_PASS) から計算し、保存しない。
 * 署名の形は社員アプリの約束事 第 1 版 (ippoan/AlcoholChecker の phone/docs/protocol-v1.md の 4・5 章)
 */
const text = new TextEncoder()

export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const SKEW_S = 300
const CODE_TTL_S = 600

export const base64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b))
export const base64url = (b: Uint8Array): string => base64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function fromBase64(s: string): Uint8Array<ArrayBuffer> | null {
  try { return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)) }
  catch { return null }
}

async function hmacKey(key: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}
async function hmac(key: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(key), text.encode(message)))
}
/** 一致した長さで時間が変わらない比べ方 (verify は一定時間) */
async function matches(key: Uint8Array<ArrayBuffer>, message: string, mac: unknown): Promise<boolean> {
  const bytes = typeof mac === 'string' ? fromBase64(mac) : null
  return bytes?.length === 32 && crypto.subtle.verify('HMAC', await hmacKey(key), bytes, text.encode(message))
}

const uuidBytes = (id: string) => Uint8Array.from(id.replace(/-/g, '').match(/../g)!, h => Number.parseInt(h, 16))
const toUuid = (b: Uint8Array) =>
  Array.from(b, x => x.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')

const MIN_PASS = 20

/** 合言葉をそろえる。携帯で手で打つと、頭が大文字になったり、間に空白が入ったりする。設定の側も入力の側もここを通す */
export const normalizePass = (pass: string): string => pass.trim().toLowerCase().replace(/[\s-]+/g, '-')

/** 携帯の証明 `{tenant_id, phone_id, at, mac}` */
export interface Proof { tenant_id: string, phone_id: string, at?: number, mac: string }

export class Keys {
  private readonly root: Uint8Array<ArrayBuffer>
  constructor(secret: string | Uint8Array<ArrayBuffer>) {
    if (secret.length < 32) throw new Error('DEMO_SECRET')
    this.root = typeof secret === 'string' ? text.encode(secret) : secret
  }

  /**
   * 審査の鍵。公開デモの鍵とは別の物になり、合言葉を替えると、前の合言葉での登録・札・コード・番号は全部使えなくなる。
   * 合言葉が無い・短いときは null (審査の口を開けない)
   */
  static async forReview(secret: string, pass: string | undefined): Promise<Keys | null> {
    const normal = normalizePass(pass ?? '')
    if (secret.length < 32 || normal.length < MIN_PASS) return null
    return new Keys(await hmac(text.encode(secret), `review-root${normal}`))
  }

  /** 入力された合言葉が、この審査の鍵の元と同じか。両方を HMAC にしてから、一定時間で比べる */
  async isReviewPass(secret: string, input: unknown): Promise<boolean> {
    if (typeof input !== 'string') return false
    return crypto.subtle.verify('HMAC', await hmacKey(text.encode(secret)), this.root, text.encode(`review-root${normalizePass(input)}`))
  }

  /** 番号の置き場の名前。鍵から作るので、合言葉を替えると前の番号は引けない */
  async numberSlot(number: string): Promise<string> { return `review-number/${base64url(await hmac(this.root, `number${number}`))}` }

  /** 知らせを送った接続元の置き場の名前。IP アドレスそのものは残さない */
  async noticeSlot(ip: string): Promise<string> { return `review-notice/${base64url(await hmac(this.root, `notice${ip}`))}` }

  phoneKey(tenant: string, phone: string) { return hmac(this.root, `phone-key${tenant}${phone}`) }

  /**
   * 1 回限りの登録のコード。32 バイト = 架空の会社の番号 16 + 期限 4 + 印 12。
   * 番号を中に入れるので、登録されるまで何も保存しない。2 回目を断るのは [Session] の仕事
   */
  async newCode(now: number): Promise<{ code: string, tenant: string }> {
    const tenant = crypto.randomUUID()
    const body = new Uint8Array(32)
    body.set(uuidBytes(tenant))
    new DataView(body.buffer).setUint32(16, now + CODE_TTL_S)
    body.set((await this.codeMac(body)).slice(0, 12), 20)
    return { code: base64url(body), tenant }
  }

  /** コードの会社の番号。形・印が違う・期限切れなら null */
  async openCode(code: unknown, now: number): Promise<string | null> {
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) return null
    const body = fromBase64(code)
    if (body?.length !== 32 || new DataView(body.buffer).getUint32(16) < now) return null
    const mac = await this.codeMac(body)
    let diff = 0
    for (let i = 0; i < 12; i++) diff |= mac[i]! ^ body[20 + i]!
    return diff === 0 ? toUuid(body.slice(0, 16)) : null
  }

  private codeMac(body: Uint8Array) { return hmac(this.root, `code${base64(body.slice(0, 20))}`) }

  /** 携帯の証明を確かめる。`at` の要る用途は、時計のずれを前後 300 秒まで受ける */
  async verifyProof(purpose: 'unregister' | 'support' | 'status', body: unknown, now: number): Promise<'ok' | 'bad_request' | 'unauthorized'> {
    const { tenant_id, phone_id, at, mac } = (body ?? {}) as Record<string, unknown>
    if (typeof tenant_id !== 'string' || !UUID.test(tenant_id) || typeof phone_id !== 'string' || !UUID.test(phone_id) || typeof mac !== 'string') return 'bad_request'
    if (purpose !== 'unregister' && !Number.isSafeInteger(at)) return 'bad_request'
    if (purpose !== 'unregister' && Math.abs(now - (at as number)) > SKEW_S) return 'unauthorized'
    const message = `alc-phone-${purpose}-v1${tenant_id}${phone_id}${purpose === 'unregister' ? '' : at}`
    return await matches(await this.phoneKey(tenant_id, phone_id), message, mac) ? 'ok' : 'unauthorized'
  }

  /** 期限のある札。`viewer` = 登録したページが携帯の状態 (審査では画面も) を見る / `device` = 携帯が画面を見せる (審査だけ) */
  async newTicket(role: 'device' | 'viewer', tenant: string, until: number): Promise<string> {
    return `${tenant}.${until}.${base64url(await hmac(this.root, `ticket-${role}${tenant}${until}`))}`
  }

  /** 札の会社の番号。違う・期限切れなら null */
  async openTicket(role: 'device' | 'viewer', ticket: string | null, now: number): Promise<string | null> {
    const [tenant, until, mac] = (ticket ?? '').split('.')
    if (!tenant || !UUID.test(tenant) || !until || !/^\d{10}$/.test(until) || Number(until) < now) return null
    return await matches(this.root, `ticket-${role}${tenant}${until}`, mac) ? tenant : null
  }
}
