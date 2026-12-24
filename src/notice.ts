/**
 * 審査用の入口に合言葉が入ったことを、メールで知らせる。応答には関わらない: 呼ぶ側は `ctx.waitUntil` に渡し、
 * ここは決して失敗を外に出さず、記録もしない。合言葉・札・コード・番号・IP アドレスは、本文に書かない
 */
interface NoticeEnv {
  /** どれか 1 つでも無ければ送らない */
  NOTICE_EMAIL?: SendEmail
  NOTIFY_FROM?: string
  NOTIFY_TO?: string
}

const QUIET_MS = 30 * 60 * 1000
const MAX_AGENT = 200

/** 送ってよければ true。30 分の間は、2 回目から false。消すのは [Session] の alarm */
export async function firstNotice(storage: Pick<DurableObjectStorage, 'get' | 'put' | 'setAlarm'>): Promise<boolean> {
  if (await storage.get('noticed')) return false
  // 間で待たない: 片方だけが残ると、ずっと送らないままになる
  await Promise.all([storage.put('noticed', true), storage.setAlarm(Date.now() + QUIET_MS)])
  return true
}

/** 外から来た文字列を 1 行にする */
const line = (value: unknown, max: number) =>
  typeof value === 'string' ? [...value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '')].slice(0, max).join('') || '不明' : '不明'

export function noticeText(request: Request, place: string, now: Date): string {
  const cf = (request.cf ?? {}) as Record<string, unknown>
  return [
    `時刻: ${now.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })} (日本時間)`,
    `入った所: ${place}`,
    `国: ${line(cf.country, 100)}`,
    `都市: ${line(cf.city, 100)}`,
    `回線の会社: ${line(cf.asOrganization, 100)}`,
    `ブラウザ: ${line(request.headers.get('User-Agent'), MAX_AGENT)}`,
    '',
    '同じ接続元からは、30 分に 1 通だけ送ります。',
  ].join('\n')
}

/** `first` = この接続元から 30 分の間で初めてか */
export async function sendNotice(env: NoticeEnv, request: Request, place: string, first: () => Promise<boolean>): Promise<void> {
  try {
    if (!env.NOTICE_EMAIL || !env.NOTIFY_FROM || !env.NOTIFY_TO) return
    const text = noticeText(request, place, new Date())
    if (!await first()) return
    await env.NOTICE_EMAIL.send({ from: env.NOTIFY_FROM, to: env.NOTIFY_TO, subject: '[社員アプリ] 審査用の入口に合言葉が入りました', text })
  }
  catch { /* 知らせは無くてもよい。入口を止めない */ }
}
