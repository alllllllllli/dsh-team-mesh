const $ = id => document.getElementById(id)
const statusLabels = {
  queued: '已排队', claimed: '已接收', running: '执行中', canceling: '取消中',
  review: '待验收', done: '已完成', canceled: '已取消', failed: '失败', lost: '已失联'
}
const groups = {
  active: ['queued', 'claimed', 'running', 'canceling'],
  problem: ['failed', 'lost'], review: ['review'], done: ['done', 'canceled']
}
const notes = {
  lost: '执行端已失联，任务可能仍在运行。请先检查原设备上的会话，再决定是否取消或重新派发。',
  canceling: '已发送取消请求，正在等待执行端确认。',
  failed: '执行失败。请查看执行记录和报告，核实原因后再派发。',
  review: '请核对执行报告与验收标准。通过验收后，服务端将正式完成任务。'
}
const format = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
})
const date = time => time ? format.format(new Date(time)) : '—'
const nameOf = harness => ({ demo: '本机自检', codex: 'Codex', opencode: 'OpenCode', dsh: 'DSH' })[harness] || harness
const targetKey = d => JSON.stringify([d.deviceId, d.workspaceId, d.harness])
const targetLabel = d => [nameOf(d.harness), d.deviceId, d.workspaceId].join(' · ')
const text = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value }
const message = (id, value) => { text(id, value || ''); $(id).hidden = !value }
function el(tag, content, className) {
  const node = document.createElement(tag)
  if (content != null) node.textContent = content
  if (className) node.className = className
  return node
}
function fields(dl, values) {
  dl.replaceChildren()
  for (const [key, value] of Object.entries(values)) {
    if (value != null && value !== '') dl.append(el('dt', key), el('dd', value))
  }
}
function stateBadge(status) {
  return el('span', statusLabels[status] || '未知', 'state ' + status)
}
let token = '', runs = [], devices = [], selected = '', detail = null, filter = 'all'
let fresh = false, writing = false, canApprove = true, generation = 0, detailVersion = 0
let lastList = '', lastDetail = '', lastTargets = '', toastTimer, refreshTimer
let pendingDispatch = null
function toast(value) {
  clearTimeout(toastTimer)
  message('toast', value)
  toastTimer = setTimeout(() => message('toast'), 4500)
}
function setConnected(ok, reason) {
  fresh = ok
  text('connection', ok ? '已连接' : '同步中断')
  $('connection').classList.toggle('disconnected', !ok)
  message('offline', reason && '无法同步。当前内容可能已过期，已暂停写入。' + reason)
  updateButtons()
}
function updateButtons() {
  const locked = !fresh || writing
  $('dispatch-button').disabled = locked || !target()?.online
  $('new-run').disabled = $('start').disabled = locked
  $('approve').disabled = locked || !canApprove || !detail?.run.sha256 || !detail?.report
  for (const control of $('dispatch').querySelectorAll('input, textarea, select, [data-close], #example')) {
    control.disabled = writing
  }
  $('cancel').disabled = locked
  for (const btn of document.querySelectorAll('[data-target]')) btn.disabled = locked
}
function clearSession(error) {
  token = ''
  generation++
  detailVersion++
  clearTimeout(refreshTimer)
  try { sessionStorage.removeItem('butler.key') } catch { /* private browsing */ }
  $('confirm').close()
  $('composer').close()
  $('dispatch').reset()
  $('login').reset()
  $('auth').hidden = false
  $('workspace').hidden = true
  $('login-button').disabled = false
  message('login-error', error)
  message('toast')
  runs = []
  devices = []
  pendingDispatch = null
  selected = lastList = lastDetail = lastTargets = ''
  detail = null
  fresh = writing = false
  canApprove = true
  $('search-box').value = ''
  $('run-list').replaceChildren()
  $('device-list').replaceChildren()
  $('target').replaceChildren()
  $('tasks').classList.remove('show-detail')
  $('run-view').hidden = true
  $('info').open = false
  for (const id of ['run-target','task-id','metadata','run-title','run-brief','run-acceptance','history','report','digest','confirm-copy','dispatch-error']) text(id,'')
  filter = 'all'
  showDevices(false)
  $('token').focus()
}
async function api(path, body) {
  const headers = { 'x-team-token': token }
  if (body) headers['Content-Type'] = 'application/json'
  const auth = generation
  const response = await fetch('/v1/' + path, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
    headers, cache: 'no-store', credentials: 'omit', redirect: 'error',
    signal: AbortSignal.timeout(10000)
  })
  if (auth === generation && (response.status === 401 || response.status === 403)) {
    clearSession('密钥无效或权限不足，请使用操作密钥重新连接。')
    throw Error('认证失败')
  }
  const data = await response.json()
  if (!response.ok || !data.ok) throw Error(data.error?.message || '请求失败')
  return data
}
function explain(e) {
  if (e.name === 'TimeoutError') return '连接超时，请检查网络。'
  if (e instanceof TypeError || e instanceof SyntaxError) return '请检查服务端地址与网络。'
  return e.message
}

function showDevices(show) {
  $('devices').hidden = !show
  $('tasks').hidden = show
  $('devices-tab').setAttribute('aria-pressed', String(show))
  $('tasks-tab').setAttribute('aria-pressed', String(!show))
}
function renderDevices() {
  const count = devices.filter(d => d.online).length
  text('online', String(count))
  text('device-summary', count + ' 在线 / ' + devices.length + ' 个执行端')
  const cards = devices.map(d => {
    const card = el('article', null, 'device-card')
    const heading = el('div', null, 'split')
    heading.append(el('h2', d.deviceId), el('span', d.online ? '在线' : '离线', 'available' + (d.online ? ' online' : '')))
    const dl = el('dl')
    fields(dl, {项目: d.workspaceId, 执行方式: nameOf(d.harness), 项目权限: d.allowWrite ? '允许写入' : '只读', 最近在线: date(d.lastSeen)})
    const btn = el('button', d.online ? '派给此设备' : '等待设备上线')
    if (d.online) {
      btn.dataset.target = targetKey(d)
      btn.onclick = () => compose(targetKey(d))
    } else btn.disabled = true
    card.append(heading, dl, btn)
    return card
  })
  $('device-list').replaceChildren(...cards)
  if ($('composer').open) renderTargets($('target').value)
}
function selectRun(id, open = true) {
  if (selected !== id) {
    detailVersion++
    selected = id
    detail = null
    lastDetail = ''
    $('run-view').hidden = true
    $('info').open = false
    if (id) {
      placeholder('正在读取任务', '', '')
      loadDetail(id)
    }
  }
  $('tasks').classList.toggle('show-detail', !!id && open)
  for (const btn of document.querySelectorAll('[data-run]')) btn.setAttribute('aria-pressed', String(btn.dataset.run === id))
  if (open && matchMedia('(max-width:760px)').matches) window.scrollTo(0, 0)
}
function placeholder(title, body, action) {
  $('placeholder').hidden = false
  text('placeholder-title', title)
  text('placeholder-message', body)
  message('start', action)
}
function renderList() {
  const query = $('search-box').value.trim().toLowerCase()
  const rows = runs.filter(r =>
    (filter === 'all' || groups[filter].includes(r.status)) &&
    [r.title, r.taskId, r.runId, r.deviceId, r.workspaceId, r.harness].some(s => s?.toLowerCase().includes(query)))
  text('total', String(runs.length))
  const reviews = runs.filter(r => r.status === 'review').length
  text('reviews', reviews ? String(reviews) : '')
  for (const btn of document.querySelectorAll('[data-filter]')) btn.setAttribute('aria-pressed', String(btn.dataset.filter === filter))
  const signature = JSON.stringify(rows.map(r => [r.runId, r.status, r.updatedAt]))
  if (lastList !== signature) {
    lastList = signature
    const buttons = rows.map(r => {
      const btn = el('button', null, 'run')
      btn.dataset.run = r.runId
      btn.setAttribute('aria-pressed', String(selected === r.runId))
      btn.onclick = () => selectRun(r.runId)
      const headline = el('span', null, 'split')
      headline.append(el('span', r.title, 'cut'), stateBadge(r.status))
      const info = el('span', null, 'split')
      info.append(el('span', targetLabel(r), 'cut'), el('time', date(r.createdAt)))
      btn.title = r.title
      btn.append(headline, info)
      return btn
    })
    $('run-list').replaceChildren(...(rows.length ? buttons : [el('p', runs.length ? '没有匹配的任务' : '还没有任务', 'no-runs')]))
  }
  $('tasks').classList.toggle('intro', runs.length === 0 && !query && filter === 'all')
  if (!rows.some(r => r.runId === selected)) selectRun(rows[0]?.runId || '', false)
  if (!rows.length) {
    if (runs.length) placeholder('没有匹配的任务', '试试其他关键词，或清除筛选条件。', '清除筛选')
    else if (devices.some(d => d.online)) placeholder('派发第一项任务', '选择在线设备，填写任务说明和验收标准。执行报告会回到这里，等你确认。', '派发任务')
    else placeholder('等待执行设备连接', '在工作电脑启动大管家执行客户端，接入后即可从这里派发任务。', '查看设备')
  }
}
function renderDetail(data) {
  const {run:r, report, events} = data
  const sig = JSON.stringify(data)
  if (sig === lastDetail) return
  const changed = !detail || r.runId !== detail.run.runId
  lastDetail = sig
  detail = data
  $('placeholder').hidden = true
  $('run-view').hidden = false
  text('task-id', r.taskId)
  $('run-status').replaceChildren(stateBadge(r.status))
  text('run-title', r.title)
  $('run-target').replaceChildren(...[nameOf(r.harness), r.deviceId, r.workspaceId].map(v => el('span', v)))
  fields($('metadata'), {执行编号: r.runId, 会话编号: r.sessionId, 轮次编号: r.turnId, 项目权限: r.allowWrite ? '允许写入' : '只读', 创建时间: date(r.createdAt), 更新时间: date(r.updatedAt)})
  text('run-brief', r.brief || '未填写')
  text('run-acceptance', r.acceptance || '未填写')
  message('run-warning', !canApprove && r.status === 'review' ? '当前密钥没有验收权限。请使用操作密钥登录后验收。' : notes[r.status])
  $('report-panel').hidden = !report
  text('report', report || '')
  text('digest', r.sha256 ? 'SHA-256  ' + r.sha256 : '')
  $('history').replaceChildren(...events.map(event => {
    const li = el('li')
    li.append(el('time', date(event.time)), el('span', event.message))
    return li
  }))
  if (!events.length) $('history').append(el('p', '等待执行端回执'))
  $('cancel').hidden = !['queued','claimed','running','review','lost'].includes(r.status) || (r.status === 'lost' && !canApprove)
  $('approve').hidden = r.status !== 'review' || !canApprove
  $('actions').hidden = $('approve').hidden && $('cancel').hidden
  if (changed) {
    $('timeline-body').scrollTop = 0
    $('report').scrollTop = 0
  }
  updateButtons()
}
async function loadDetail(id) {
  const version = ++detailVersion
  try {
    const data = await api('runs/detail?runId=' + encodeURIComponent(id))
    if (version === detailVersion && selected === id) renderDetail(data)
  } catch (e) {
    if (version === detailVersion) {
      setConnected(false, explain(e))
      if (!detail) placeholder('读取任务失败', '正在自动重试。', '')
    }
  }
}
async function refresh() {
  if (!token) return
  clearTimeout(refreshTimer)
  const version = ++generation
  try {
    const data = await api('snapshot')
    if (version !== generation) return
    if ($('workspace').hidden) {
      try { sessionStorage.setItem('butler.key', token) } catch { /* private browsing */ }
      $('auth').hidden = true
      $('workspace').hidden = false
      $('token').value = ''
    }
    const prev = selected
    const wasFresh = fresh
    if (canApprove !== (data.canApprove !== false)) {
      canApprove = data.canApprove !== false
      lastDetail = ''
    }
    runs = data.runs.sort((a,b) => b.createdAt - a.createdAt)
    devices = data.devices.sort((a,b) => targetKey(a).localeCompare(targetKey(b)))
    // Avoid replacing focused inputs and buttons for each device heartbeat.
    const targets = JSON.stringify(devices.map(d => [targetKey(d), d.online, d.allowWrite, date(d.lastSeen)]))
    if (targets !== lastTargets) { lastTargets = targets; renderDevices() }
    renderList()
    setConnected(true)
    // Large report bodies are immutable. Re-read when state changes or after reconnecting.
    const row = runs.find(r => r.runId === selected)
    if (prev && prev === selected && (!lastDetail || !wasFresh ||
        row?.updatedAt !== detail?.run.updatedAt || row?.status !== detail?.run.status ||
        row?.sha256 !== detail?.run.sha256 || groups.active.includes(row?.status))) {
      await loadDetail(selected)
    }
  } catch (e) {
    if (version !== generation) return
    if ($('workspace').hidden) clearSession(explain(e))
    else setConnected(false, explain(e))
  } finally {
    if (version === generation) refreshTimer = setTimeout(refresh, document.hidden ? 15000 : 3000)
  }
}

function resetList() {
  $('search-box').value = ''
  filter = 'all'
  renderList()
}
function target() {
  return devices.find(d => targetKey(d) === $('target').value)
}
function targetNote() {
  const d = target()
  $('example').hidden = d?.harness !== 'demo' || !d.online
  let note = '请在目标电脑启动执行客户端，等待设备上线。'
  if (d?.online) note = d.harness === 'demo'
    ? '自检模式仅生成固定的环境检查报告，不运行模型，也不执行自定义任务。'
    : (d.allowWrite ? '允许写入项目。' : '项目为只读。') + '此操作将调用模型，可能产生费用。'
  text('target-note', note)
  updateButtons()
}
function renderTargets(preferred) {
  const options = devices.map(d => {
    const option = new Option(targetLabel(d) + (d.online ? '' : '（离线）'), targetKey(d))
    option.disabled = !d.online
    return option
  })
  // Never silently redirect an existing draft to another project after a disconnect.
  if (preferred && !devices.some(d => targetKey(d) === preferred)) {
    const missing = new Option('原设备已断开，请重新选择', preferred)
    missing.disabled = true
    options.unshift(missing)
  }
  if (!options.length) options.push(new Option('暂无设备', ''))
  $('target').replaceChildren(...options)
  const online = devices.find(d => d.online)
  if (preferred || online) $('target').value = preferred || targetKey(online)
  targetNote()
}
function compose(preferred) {
  message('dispatch-error')
  renderTargets(preferred || $('target').value)
  $('composer').showModal()
}
function confirmAction(title, body, action, danger = false) {
  const dialog = $('confirm')
  text('confirm-title', title)
  text('confirm-copy', body)
  text('confirm-action', action)
  $('confirm-action').className = danger ? 'danger' : 'primary'
  dialog.returnValue = ''
  dialog.showModal()
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), {once:true}))
}
$('decline').onclick = () => $('confirm').close()
$('confirm-action').onclick = () => $('confirm').close('yes')
$('composer').oncancel = e => { if (writing) e.preventDefault() }
$('dispatch').onsubmit = async e => {
  e.preventDefault()
  const d = target()
  if (!fresh || writing || !d?.online) return
  message('dispatch-error')
  const payload = {deviceId:d.deviceId, workspaceId:d.workspaceId, harness:d.harness}
  for (const key of ['title','brief','acceptance']) {
    payload[key] = $(key).value.trim()
    if (!payload[key]) {
      message('dispatch-error', '请填写任务标题、说明和验收标准。')
      $(key).focus()
      return
    }
  }
  if (d.harness !== 'demo') {
    const note = d.allowWrite ? '执行端可修改该项目。' : '执行端只读访问该项目。'
    if (!await confirmAction('确认调用模型？', targetLabel(d) + '\n' + payload.title + '\n' + note + '运行模型可能产生费用。', '确认派发')) return
    if (!fresh || targetKey(d) !== $('target').value || !target()?.online || target().allowWrite !== d.allowWrite) {
      message('dispatch-error', '设备状态已变更，请重新确认。')
      return
    }
  }
  const signature = JSON.stringify(payload)
  // Preserve the same id across retries when a response is lost.
  if (pendingDispatch?.signature !== signature) {
    const requestId = crypto.randomUUID?.() || [...crypto.getRandomValues(new Uint8Array(16))].map(n=>n.toString(16).padStart(2,'0')).join('')
    pendingDispatch = {requestId, signature}
  }
  const auth = token
  writing = true
  updateButtons()
  try {
    const {run} = await api('runs', {...payload, requestId: pendingDispatch.requestId})
    if (auth !== token) return
    pendingDispatch = null
    $('composer').close()
    $('dispatch').reset()
    showDevices(false)
    runs = [run, ...runs.filter(r => r.runId !== run.runId)]
    resetList()
    selectRun(run.runId)
    toast('任务已派发')
    refresh()
  } catch (err) {
    if (auth === token) message('dispatch-error', explain(err) + ' 如未收到回执，保持内容不变重试可避免重复建单。')
  } finally { writing = false; updateButtons() }
}
async function act(approve) {
  if (!detail || writing || !fresh) return
  const r = detail.run
  const copy = approve ? '请核实报告满足验收标准。确认后将完成任务。'
    : r.status === 'lost' ? '设备已失联，取消只能关闭服务端记录。原执行可能仍在运行，请先检查目标设备。'
    : '取消后无法撤销。已执行的操作不会自动回滚。'
  const action = approve ? '验收通过' : '取消任务'
  if (!await confirmAction('确认' + action + '？', r.title + '\n' + copy, action, !approve)) return
  if (!fresh || r.runId !== selected || r.status !== detail?.run.status || r.sha256 !== detail?.run.sha256) {
    toast('状态已变化，请重新核对任务。')
    return
  }
  const auth = token
  writing = true
  updateButtons()
  try {
    const {run} = await api(approve ? 'runs/approve' : 'runs/cancel', {runId:r.runId, sha256:approve ? r.sha256 : undefined})
    if (auth === token) {
      toast(statusLabels[run.status] || '已提交')
      if (filter !== 'all' && !groups[filter].includes(run.status)) filter = 'all'
    }
  } catch (e) {
    if (auth === token) toast(explain(e))
  } finally {
    writing = false
    if (auth === token) refresh()
  }
}
$('approve').onclick = () => act(true)
$('cancel').onclick = () => act(false)
$('download').onclick = () => {
  if (!detail?.report) return
  const link = el('a')
  link.download = 'report-' + detail.run.taskId + '.md'
  link.href = URL.createObjectURL(new Blob([detail.report], {type:'text/plain;charset=utf-8'}))
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}
$('devices-tab').onclick = () => showDevices(true)
$('tasks-tab').onclick = () => { showDevices(false); $('tasks').classList.remove('show-detail') }
$('to-list').onclick = () => $('tasks').classList.remove('show-detail')
$('reload').onclick = refresh
$('logout').onclick = () => clearSession()
$('new-run').onclick = () => compose()
$('start').onclick = () => {
  if (runs.length) resetList()
  else if (devices.some(d => d.online)) compose()
  else showDevices(true)
}
$('target').onchange = targetNote
$('example').onclick = () => {
  if (target()?.harness !== 'demo') return
  const example = { title: '执行端连接自检', brief: '运行内置环境自检并上传结果。', acceptance: '可查看并下载该设备的自检报告。' }
  for (const [id, value] of Object.entries(example)) {
    if (!$(id).value.trim()) $(id).value = value
  }
  $('dispatch-button').focus()
}
$('search-box').oninput = renderList
for (const btn of document.querySelectorAll('[data-filter]')) btn.onclick = () => {
  filter = btn.dataset.filter
  renderList()
}
for (const btn of document.querySelectorAll('[data-close]')) btn.onclick = () => $('composer').close()
$('login').onsubmit = e => {
  e.preventDefault()
  token = $('token').value.trim()
  if (!token) { message('login-error', '请输入操作密钥。'); return }
  $('login-button').disabled = true
  refresh()
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh() })
const fragment = new URLSearchParams(location.hash.slice(1))
if (fragment.has('token')) {
  token = fragment.get('token') || ''
  history.replaceState(null, '', location.pathname)
  fragment.delete('token')
} else {
  try { token = sessionStorage.getItem('butler.key') || '' } catch { /* private browsing */ }
}
if (token) { $('login-button').disabled = true; refresh() }
else $('token').focus()
