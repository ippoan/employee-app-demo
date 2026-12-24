const PROTOCOL = 'openid4vci-v1'
const PRE_AUTHORIZED = 'urn:ietf:params:oauth:grant-type:pre-authorized_code'
const $ = id => document.getElementById(id)
const say = (id, text, kind = '') => { $(id).textContent = text; $(id).className = `state ${kind}` }

const supported = globalThis.DigitalCredential?.userAgentAllowsProtocol?.(PROTOCOL) === true
/** 携帯は、見せる側。自分の画面を自分で見に行かない */
const isPhone = /Android/.test(navigator.userAgent)
/** 合言葉と札。ページを閉じたら忘れる */
let pass = sessionStorage.getItem('pass')
let viewer = sessionStorage.getItem('viewer')
let registered = false

class Refused extends Error { constructor(status) { super(); this.status = status } }
const TEXT = {
  401: 'Wrong passphrase / 合言葉が違います',
  429: 'Too many attempts. Wait a minute and try again / 回数が多すぎます。1 分待ってもう一度押してください',
  503: 'The review page is closed now / 審査用のページは今、閉じています',
}
const textOf = e => TEXT[e.status] ?? 'Network error. Please try again / 通信できません。もう一度押してください'
async function call(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pass, ...body }) })
  if (!res.ok) throw new Refused(res.status)
  return res.json()
}

// --- 合言葉 ---
/** 押した操作の直後に Chrome の画面を出せるよう、コードは先に取っておく (期限 10 分) */
let next = null
async function prepare() { next = { ...await call('/demo/start'), at: Date.now() } }

function lock(text = '') {
  sessionStorage.clear()
  pass = null
  setViewer(null)
  $('steps').hidden = true
  $('lock').hidden = false
  say('lock-state', text, 'ng')
}
async function unlock() {
  $('open').disabled = true
  say('lock-state', 'Checking… / 確かめています…')
  try {
    await prepare()
    sessionStorage.setItem('pass', pass)
    $('pass').value = ''
    $('lock').hidden = true
    $('steps').hidden = false
    void refresh()
  }
  catch (e) {
    if (e.status === 401) lock(textOf(e))
    else say('lock-state', textOf(e), 'ng')
  }
  $('open').disabled = false
}
$('lock-form').addEventListener('submit', (e) => {
  e.preventDefault()
  pass = $('pass').value
  void unlock()
})
$('show-pass').addEventListener('change', (e) => { $('pass').type = e.target.checked ? 'text' : 'password' })

function setViewer(ticket) {
  if (ticket === viewer) return
  viewer = ticket
  registered = false
  if (ticket) sessionStorage.setItem('viewer', ticket)
  else sessionStorage.removeItem('viewer')
  $('number-box').hidden = true
  $('number').textContent = ''
  stopped = false
  leave()
}

// --- 登録 ---
if (!supported) {
  $('register').disabled = true
  say('register-state', 'To register, open this page in Chrome 155 or later / 登録するには、Chrome 155 以上で開いてください', 'ng')
}
$('register').addEventListener('click', async () => {
  $('register').disabled = true
  let problem = null
  try {
    if (!next || Date.now() - next.at > 8 * 60_000) await prepare()
    const offer = next
    next = null
    setViewer(offer.viewer)
    say('register-state', 'Waiting for the phone… / 携帯を待っています…')
    await navigator.credentials.create({ digital: { requests: [{
      protocol: PROTOCOL,
      data: {
        credential_issuer: location.origin,
        credential_configuration_ids: ['org.ippoan.employee-phone'],
        grants: { [PRE_AUTHORIZED]: { 'pre-authorized_code': offer.code } },
      },
    }] } })
  }
  catch (e) { if (e instanceof Refused) problem = e /* ほかは、返事が無くても登録が済んでいることがある。下でサーバーに聞く */ }
  $('register').disabled = false
  if (problem?.status === 401) return lock(textOf(problem))
  await refresh()
  if (problem || !registered) say('register-state', problem ? textOf(problem) : 'Not registered. Please try again / 登録できていません。もう一度押してください', 'ng')
  await prepare().catch(() => {})
})

// --- 番号で見る ---
$('watch-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  $('watch-open').disabled = true
  try {
    setViewer((await call('/review/watch', { number: $('watch-number').value.replace(/\D/g, '') })).viewer)
    say('watch-state', 'Ready. Now share the screen from the app (step 3) / 用意できました。アプリから画面を共有してください (3)', 'ok')
    await refresh()
  }
  catch (e) {
    if (e.status === 401) lock(textOf(e))
    else say('watch-state', e.status === 404 || e.status === 400 ? 'No phone with this number. Check the number on the phone / この番号の携帯はありません。携帯に出ている番号を確かめてください' : textOf(e), 'ng')
  }
  $('watch-open').disabled = false
})

// --- 携帯の状態 ---
const onOff = v => v === null ? 'n/a / 無し' : v ? 'on / オン' : 'off / オフ'
async function refresh() {
  const ticket = viewer
  if (!ticket || !pass) return
  const headers = { Authorization: `Bearer ${ticket}` }
  const res = await fetch('/demo/state', { headers }).catch(() => null)
  if (ticket !== viewer) return
  // 合言葉が替わったか、札の期限が切れた
  if (res?.status === 401) return setViewer(null)
  if (!res?.ok) return
  const s = await res.json()
  if (ticket !== viewer) return
  if (s.registered && !registered) say('register-state', 'Registered / 登録できました', 'ok')
  if (!s.registered && (registered || s.removed)) {
    say('register-state', 'The registration was removed / 登録は消えています')
    say('watch-state', '')
    $('number-box').hidden = true
    $('number').textContent = ''
  }
  registered = s.registered
  $('status').textContent = s.registered && s.status
    ? `What the company sees / 会社から見える携帯の状態: app ${s.status.app}, Android ${s.status.android}, accessibility (ユーザー補助) ${onOff(s.status.can_control)}, NFC ${onOff(s.status.nfc)}`
    : ''
  if (!registered) return leave()
  if (isPhone) say('share-state', 'Open this page on a computer and enter the number above / パソコンでこのページを開き、上の番号を入れてください')
  else if (!stopped) join()
  if ($('number').textContent) return
  const got = await fetch('/review/number', { method: 'POST', headers }).then(r => r.ok ? r.json() : null).catch(() => null)
  if (!got || ticket !== viewer || !registered) return
  $('number').textContent = got.number.replace(/^(...)/, '$1 ')
  $('number-box').hidden = false
}
setInterval(() => { if (!document.hidden) void refresh() }, 4000)

// --- 画面を見る ---
let socket = null, peer = null, chat = null
/** ほかのページに替わった。取り合いにならないよう、ボタンを押すまで入り直さない */
let stopped = false

function join() {
  if (socket) return
  $('watch-here').hidden = true
  say('share-state', 'Waiting for the app to share / アプリの「サポートを受ける」を待っています')
  const ws = socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/room/viewer?role=admin&token=${encodeURIComponent(viewer)}`)
  const ping = setInterval(() => ws.readyState === 1 && ws.send('{"type":"ping"}'), 30_000)
  ws.onmessage = e => { if (ws === socket) void onSignal(JSON.parse(e.data)) }
  ws.onclose = () => {
    clearInterval(ping)
    if (ws === socket) leave()
  }
}
function leave() {
  const ws = socket
  socket = null
  ws?.close()
  drop()
  $('watch-here').hidden = !stopped
  if (stopped) say('share-state', 'Now viewed on another page / ほかのページで見ています')
  else say('share-state', registered ? 'Reconnecting / つなぎ直しています' : 'Register the phone, or enter its number on this computer / 携帯を登録するか、このパソコンで番号を入れてください')
}
$('watch-here').addEventListener('click', () => {
  stopped = false
  join()
})
function drop() {
  peer?.close()
  peer = chat = null
  $('screen').hidden = true
  $('buttons').replaceChildren()
}
const send = message => socket?.readyState === 1 && socket.send(JSON.stringify(message))

async function onSignal(m) {
  if (m.type === 'replaced') {
    stopped = true
    leave()
  }
  else if (m.type === 'peer_left') {
    drop()
    say('share-state', 'Sharing ended / 共有が終わりました')
  }
  else if (m.type === 'sdp_offer') {
    drop()
    const p = peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] })
    p.onicecandidate = e => e.candidate && p === peer && send({ type: 'ice_candidate', candidate: { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex } })
    p.ontrack = (e) => {
      $('screen').srcObject = new MediaStream([e.track])
      $('screen').hidden = false
    }
    p.onconnectionstatechange = () => {
      if (p !== peer) return
      if (p.connectionState === 'connected') say('share-state', 'Viewing the phone / 携帯の画面を見ています', 'ok')
      if (p.connectionState === 'failed') say('share-state', 'Could not connect directly. Please use the same Wi-Fi network / 直接つながりませんでした。同じ Wi-Fi で試してください', 'ng')
    }
    chat = p.createDataChannel('chat', { negotiated: true, id: 1 })
    chat.onmessage = e => showButtons(JSON.parse(e.data))
    await p.setRemoteDescription({ type: 'offer', sdp: m.sdp })
    await p.setLocalDescription(await p.createAnswer())
    if (p === peer) send({ type: 'sdp_answer', sdp: p.localDescription.sdp })
  }
  else if (m.type === 'ice_candidate' && peer) await peer.addIceCandidate(m.candidate).catch(() => {})
}

/** 携帯が出すボタンの名前は日本語なので、英語を添える */
const LABEL = { back: 'Back', home: 'Home', recents: 'Recents', notifications: 'Notifications', look_left: 'Look left', look_right: 'Look right', camera: 'Camera', end: 'Stop sharing' }
function showButtons(m) {
  if (m.type !== 'phone') return
  $('buttons').replaceChildren(...m.phone.buttons.map((b) => {
    const el = document.createElement('button')
    el.className = 'small'
    el.textContent = LABEL[b.id] ? `${LABEL[b.id]} / ${b.label}` : b.label
    el.onclick = () => pointer({ t: 'button', id: b.id })
    return el
  }))
}

// --- 操作 ---
const pointer = p => chat?.readyState === 'open' && chat.send(JSON.stringify({ type: 'pointer', pointer: p }))
const video = $('screen')
let down = false
function at(e) {
  const r = video.getBoundingClientRect()
  const clamp = v => Math.min(1, Math.max(0, v))
  return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) }
}
video.addEventListener('pointerdown', (e) => {
  down = true
  video.setPointerCapture(e.pointerId)
  pointer({ t: 'touch', a: 0, ...at(e) })
})
video.addEventListener('pointermove', e => down && pointer({ t: 'touch', a: 2, ...at(e) }))
for (const type of ['pointerup', 'pointercancel']) {
  video.addEventListener(type, (e) => {
    if (down) pointer({ t: 'touch', a: 1, ...at(e) })
    down = false
  })
}
video.addEventListener('wheel', (e) => {
  e.preventDefault()
  pointer({ t: 'wheel', ...at(e), d: Math.sign(e.deltaY) })
}, { passive: false })

if (pass) void unlock()
