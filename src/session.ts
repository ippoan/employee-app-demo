import { DurableObject } from 'cloudflare:workers'

/** デモの登録の寿命 */
const LIFE_MS = 24 * 60 * 60 * 1000

/**
 * デモの登録 1 件 (架空の会社 1 つ = 携帯 1 台)。24 時間で全部消える。
 * 持つのは登録の番号と、携帯が知らせた状態だけ
 */
export class Session extends DurableObject {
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
  }

  /** 登録が生きているときだけ保存する。確認と保存を分けると、間に登録が消えたときに状態だけが残る */
  async saveStatus(phone: string, status: unknown): Promise<boolean> {
    if (!await this.isActive(phone)) return false
    await this.ctx.storage.put('status', status)
    return true
  }

  async state(): Promise<{ registered: boolean, removed: boolean, status: unknown }> {
    const all = await this.ctx.storage.get(['phone', 'removed', 'status'])
    const removed = all.get('removed') === true
    return { registered: all.has('phone') && !removed, removed, status: all.get('status') ?? null }
  }

  override async alarm(): Promise<void> { await this.ctx.storage.deleteAll() }
}
