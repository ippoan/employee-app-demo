const PROTOCOL = 'openid4vci-v1'
const PRE_AUTHORIZED = 'urn:ietf:params:oauth:grant-type:pre-authorized_code'
const KEY = 'viewer'
const $ = id => document.getElementById(id)
const say = (id, text, kind = '') => { $(id).textContent = text; $(id).className = `state ${kind}` }

const supported = globalThis.DigitalCredential?.userAgentAllowsProtocol?.(PROTOCOL) === true
let viewer = localStorage.getItem(KEY)
/** 押した操作の直後に Chrome の画面を出せるよう、コードは先に取っておく (期限 10 分) */
let next = null

async function prepare() {
  const res = await fetch('/demo/start', { method: 'POST' })
  if (!res.ok) throw new Error(res.status === 429 ? '回数が多すぎます。1 分待って読み込み直してください / Too many attempts. Wait a minute and reload' : '通信できません。読み込み直してください / Network error. Please reload')
  next = { ...await res.json(), at: Date.now() }
}

if (!supported) {
  $('register').disabled = true
  say('register-state', 'この Chrome では登録できません。Chrome 155 以上で開いてください / Please use Chrome 155 or later', 'ng')
}
else prepare().catch(e => say('register-state', e.message, 'ng'))

$('register').addEventListener('click', async () => {
  $('register').disabled = true
  try {
    if (!next || Date.now() - next.at > 8 * 60_000) await prepare()
    const offer = next
    next = null
    viewer = offer.viewer
    localStorage.setItem(KEY, viewer)
    say('register-state', '携帯を待っています… / Waiting for the phone…')
    await navigator.credentials.create({ digital: { requests: [{
      protocol: PROTOCOL,
      data: {
        credential_issuer: location.origin,
        credential_configuration_ids: ['org.ippoan.employee-phone'],
        grants: { [PRE_AUTHORIZED]: { 'pre-authorized_code': offer.code } },
      },
    }] } })
  }
  catch { /* 返事が無くても、登録は済んでいることがある。下でサーバーに聞く */ }
  await refresh()
  if (!registered) say('register-state', '登録できていません。もう一度押してください / Not registered. Please try again', 'ng')
  await prepare().catch(() => {})
  $('register').disabled = false
})

// --- 携帯の状態 ---
let registered = false
const onOff = v => v === null ? '無し / n/a' : v ? 'オン / on' : 'オフ / off'
async function refresh() {
  if (!viewer) return
  const res = await fetch('/demo/state', { headers: { Authorization: `Bearer ${viewer}` } }).catch(() => null)
  if (!res?.ok) return
  const s = await res.json()
  if (s.registered && !registered) say('register-state', '登録できました / Registered', 'ok')
  if (!s.registered && (registered || s.removed)) say('register-state', '登録は消えています / The registration was removed')
  registered = s.registered
  $('status').textContent = s.registered && s.status
    ? `会社から見える携帯の状態 / What the company sees: アプリ ${s.status.app}, Android ${s.status.android}, ユーザー補助 (accessibility) ${onOff(s.status.can_control)}, NFC ${onOff(s.status.nfc)}`
    : ''
}
setInterval(() => { if (!document.hidden) void refresh() }, 4000)
void refresh()
