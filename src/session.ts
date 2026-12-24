import { DurableObject } from 'cloudflare:workers'
import { firstNotice } from './notice.ts'

/** デモの登録の寿命 */
const LIFE_MS = 24 * 60 * 60 * 1000
const MAX_MESSAGE = 64 * 1024

type Role = 'device' | 'admin'
/** 相手へ通す物だけを書く。ほかは捨てる */
const RELAY: Record<Role, ReadonlySet<string>> = {
  device: new Set(['sdp_offer', 'ice_candidate']),
  admin: new Set(['sdp_answer', 'ice_candidate', 'end_share']),
}

/**
 * デモの登録 1 件 (架空の会社 1 つ = 携帯 1 台)。24 時間で全部消える。
 * 持つのは登録の番号と、携帯が知らせた状態だけ。審査の住所では、画面の共有の部屋と、パソコンで見るための 6 けたの番号も持つ。
 * 画面の映像は通らない (携帯とページの間を直接流れる)
 */
export class Session extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'))
  }

  /** コードを使い切る。もう使われていれば null */
  async claim(): Promise<string | null> {
    if (await this.ctx.storage.get('phone')) return null
    const phone = crypto.randomUUID()
    await this.ctx.storage.put('phone', phone)
    await this.ctx.storage.setAlarm(Date.now() + LIFE_MS)
    return phone
  }

  async isActive(phone: string): Promise<boolean> {
    return await this.ctx.storage.get('phone') === phone && !(await this.ctx.storage.get('removed'))
  }

  /** 登録を消す。コードをもう一度使えないように、消した印は寿命まで残す */
  async remove(phone: string): Promise<void> {
    if (await this.ctx.storage.get('phone') !== phone) return
    await this.ctx.storage.delete('status')
    await this.ctx.storage.put('removed', true)
    this.closeAll()
  }

  /** 登録が生きているときだけ保存する。確認と保存を分けると、間に登録が消えたときに状態だけが残る */
  async saveStatus(phone: string, status: unknown): Promise<boolean> {
    if (!await this.isActive(phone)) return false
    await this.ctx.storage.put('status', status)
    return true
  }

  /** 登録が残っているか (携帯を問わない) */
  async isRegistered(): Promise<boolean> { return (await this.state()).registered }

  async state(): Promise<{ registered: boolean, removed: boolean, status: unknown }> {
    const all = await this.ctx.storage.get(['phone', 'removed', 'status'])
    const removed = all.get('removed') === true
    return { registered: all.has('phone') && !removed, removed, status: all.get('status') ?? null }
  }

  override async alarm(): Promise<void> {
    this.closeAll()
    await this.ctx.storage.deleteAll()
  }

  // --- 審査だけ: 6 けたの番号 ---

  async number(): Promise<string | null> { return await this.ctx.storage.get<string>('number') ?? null }

  /** この登録の番号を決める。同時に呼ばれて先に決まっていれば、そちらを返す */
  async setNumber(candidate: string): Promise<string> {
    const now = await this.number()
    if (now) return now
    await this.ctx.storage.put('number', candidate)
    return candidate
  }

  /**
   * 番号 → 登録の対応を 1 件だけ持つ置き場として使う (登録とは別の名前の Durable Object)。使用中なら false。
   * 別の class にしないのは、class を足すと前の版へ戻せなくなるため
   */
  async reserve(tenant: string): Promise<boolean> {
    if (await this.ctx.storage.get('tenant')) return false
    await this.ctx.storage.put('tenant', tenant)
    await this.ctx.storage.setAlarm(Date.now() + LIFE_MS)
    return true
  }

  async reserved(): Promise<string | null> { return await this.ctx.storage.get<string>('tenant') ?? null }

  /** 知らせを送った接続元の置き場として使う (これも別の名前の Durable Object)。30 分で消える */
  async firstNotice(): Promise<boolean> { return firstNotice(this.ctx.storage) }

  // --- 審査だけ: 画面の共有の部屋。役ごとに 1 人。入り直しは、前の接続を切って替わる ---

  override async fetch(request: Request): Promise<Response> {
    const role = new URL(request.url).searchParams.get('role') as Role
    if (!await this.isRegistered()) return new Response(null, { status: 401 })
    for (const old of this.ctx.getWebSockets(role)) {
      // 見るページが取り合いにならないよう、替わったことを先に知らせる (閉じ終わるまでは数秒かかることがある)
      if (role === 'admin' && old.readyState === WebSocket.OPEN) old.send('{"type":"replaced"}')
      old.serializeAttachment({ replaced: true })
      old.close(1000, 'replaced')
    }
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server, [role])
    const other: Role = role === 'device' ? 'admin' : 'device'
    if (this.live(other).length > 0) {
      this.send(other, { type: 'peer_joined', role })
      server.send(JSON.stringify({ type: 'peer_joined', role: other }))
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  private closeAll() { for (const ws of this.ctx.getWebSockets()) ws.close(1000, 'removed') }

  private live(role: Role) {
    return this.ctx.getWebSockets(role).filter(ws => ws.readyState === WebSocket.OPEN && !ws.deserializeAttachment()?.replaced)
  }

  private send(role: Role, message: unknown) {
    for (const ws of this.live(role)) ws.send(typeof message === 'string' ? message : JSON.stringify(message))
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE || ws.deserializeAttachment()?.replaced) return
    const role = this.ctx.getTags(ws)[0] as Role
    let type: unknown
    try { type = JSON.parse(message)?.type }
    catch { return }
    if (typeof type === 'string' && RELAY[role].has(type)) this.send(role === 'device' ? 'admin' : 'device', message)
  }

  override webSocketClose(ws: WebSocket): void {
    // 閉じ返さないと、相手の側はいつまでも「閉じている途中」のままになる
    ws.close()
    if (ws.deserializeAttachment()?.replaced) return
    const role = this.ctx.getTags(ws)[0] as Role
    this.send(role === 'device' ? 'admin' : 'device', { type: 'peer_left', role })
  }
}
