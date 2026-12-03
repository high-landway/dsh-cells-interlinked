/**
 * The hub's read-only overview page.
 *
 * The hub speaks JSON everywhere; this is the one place built for a person. It
 * renders nothing itself: the page polls the same public routes (`/api/v1/peers`,
 * `progress`, `changes`, `board`) that a script would, so there is no second source
 * of truth to keep in sync. It is read-only on purpose — actions stay with the
 * agent and the documented routes.
 */

/**
 * Build the page.
 * @param {{ name: string, version: string, viewUrl: string }} input - hub identity.
 * @returns {string} the HTML document.
 */
export function renderViewPage({ name, version, viewUrl }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(name)} · cells interlinked</title>
<style>
  :root { color-scheme: light dark }
  body { margin: 0; font: 14px/1.55 ui-sans-serif, system-ui, sans-serif; background: #0f1115; color: #e6e8ee }
  header { padding: 14px 22px; border-bottom: 1px solid #23262e; display: flex; gap: 14px; align-items: baseline; flex-wrap: wrap }
  header b { font-size: 16px }
  header code { color: #8b93a7; font-size: 12px }
  header span { color: #8b93a7; font-size: 12px }
  main { padding: 16px 22px 60px; display: grid; gap: 18px; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)) }
  section { border: 1px solid #23262e; border-radius: 12px; background: #13161d; overflow: hidden; display: flex; flex-direction: column }
  h2 { margin: 0; padding: 10px 14px; font-size: 13px; letter-spacing: .04em; text-transform: uppercase; color: #9aa3b5; border-bottom: 1px solid #23262e; background: #171a22 }
  .body { padding: 8px 0; max-height: 42vh; overflow: auto }
  .row { padding: 7px 14px; border-bottom: 1px solid #1b1f27; display: grid; gap: 2px }
  .row:last-child { border-bottom: 0 }
  .who { font-size: 12px; color: #8b93a7 }
  .text { white-space: pre-wrap; word-break: break-word }
  .tag { display: inline-block; font-size: 11px; padding: 0 6px; border-radius: 999px; border: 1px solid #3a4152; color: #9aa3b5; margin-right: 6px }
  .ok { color: #34d399; border-color: #2f6f57 }
  .bad { color: #f87171; border-color: #7f2f2f }
  .wait { color: #fbbf24; border-color: #7f6a2f }
  .empty { padding: 10px 14px; color: #6b7385 }
  .muted { color: #6b7385 }
</style></head>
<body>
<header>
  <b>${escapeHtml(name)}</b>
  <span>cells interlinked · v${escapeHtml(version)}</span>
  <span>read-only overview</span>
  <span id="stat"></span>
  <code>${escapeHtml(viewUrl)}</code>
</header>
<main>
  <section><h2>Peers</h2><div class="body" id="peers"><div class="empty">loading…</div></div></section>
  <section><h2>Dispatches</h2><div class="body" id="dispatches"><div class="empty">loading…</div></div></section>
  <section><h2>Changes</h2><div class="body" id="changes"><div class="empty">loading…</div></div></section>
  <section><h2>Board</h2><div class="body" id="board"><div class="empty">loading…</div></div></section>
</main>
<script>
  const stat = document.getElementById('stat')
  const esc = c => String(c == null ? '' : c).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]))
  const get = async path => { const r = await fetch(path); if (!r.ok) throw new Error(path + ' ' + r.status); return r.json() }
  const empty = msg => '<div class="empty">' + esc(msg) + '</div>'
  const stamp = at => at ? new Date(at).toLocaleTimeString() : ''

  function peers(list) {
    if (!list || list.length === 0) return empty('No peer has registered yet.')
    return list.map(p => {
      const s = p.stats || {}
      const state = p.stale ? 'stale' : (p.available ? 'available' : 'busy')
      const cls = p.stale ? 'bad' : (p.available ? 'ok' : 'wait')
      const caps = (p.capabilities || []).join(', ') || 'no capabilities'
      const err = p.lastError ? '<div class="text muted">last failure: ' + esc(p.lastError.message) + '</div>' : ''
      return '<div class="row"><div class="who"><span class="tag ' + cls + '">' + esc(state) + '</span>' +
        esc(p.name) + ' · ' + esc(p.delivery) + ' · ' + esc(caps) + '</div>' +
        '<div class="text muted">' + (s.answered || 0) + ' answered · ' + (s.notified || 0) + ' notified · ' +
        (s.failed || 0) + ' failed · heard ' + (p.seenSecondsAgo == null ? 'never' : p.seenSecondsAgo + 's ago') + '</div>' + err + '</div>'
    }).join('')
  }

  function dispatches(list) {
    if (!list || list.length === 0) return empty('No dispatch yet.')
    return list.slice().reverse().map(d => {
      const cls = d.status === 'answered' || d.status === 'noted' ? 'ok' : d.status === 'failed' ? 'bad' : 'wait'
      const answer = d.answer ? '<div class="text">' + esc(d.answer).slice(0, 600) + '</div>' : ''
      const files = (d.files || []).length ? '<div class="text muted">' + (d.files || []).length + ' file(s)</div>' : ''
      return '<div class="row"><div class="who"><span class="tag ' + cls + '">' + esc(d.status) + '</span>' +
        esc(d.kind || 'dispatch') + ' ' + esc(d.id) + ' → ' + esc(d.peerName) + ' · ' + stamp(d.at) + '</div>' +
        '<div class="text muted">' + esc(d.prompt).slice(0, 240) + '</div>' + answer + files + '</div>'
    }).join('')
  }

  function changes(list) {
    if (!list || list.length === 0) return empty('No peer change recorded yet.')
    return list.slice().reverse().map(c => {
      const files = (c.files || []).map(f => {
        const cls = f.status === 'applied' ? 'ok' : f.status === 'conflict' ? 'bad' : 'wait'
        const reason = f.reason ? ' — ' + esc(f.reason) : ''
        return '<div class="row"><div class="who"><span class="tag ' + cls + '">' + esc(f.status) + '</span>' +
          esc(f.path) + ' <span class="muted">+' + f.added + '/-' + f.removed + esc(reason) + '</span></div></div>'
      }).join('')
      return '<div class="row"><div class="who">' + esc(c.peerName) + ' · ' + esc(c.id) +
        ' · ' + esc(c.dispatchId || '') + ' · ' + stamp(c.at) + '</div>' + files + '</div>'
    }).join('')
  }

  function board(list) {
    if (!list || list.length === 0) return empty('The board is empty.')
    return list.slice().reverse().map(m => '<div class="row"><div class="who">#' + m.seq + ' · ' +
      esc(m.from && m.from.name ? m.from.name : 'unknown') + ' · ' + esc(m.kind || 'note') + ' · ' + stamp(m.at) + '</div>' +
      '<div class="text">' + esc(m.text) + '</div></div>').join('')
  }

  async function tick() {
    try {
      const [p, d, c, b] = await Promise.all([
        get('/api/v1/peers'), get('/api/v1/progress'), get('/api/v1/changes?limit=20'), get('/api/v1/board?limit=40'),
      ])
      document.getElementById('peers').innerHTML = peers(p.peers)
      document.getElementById('dispatches').innerHTML = dispatches(d.dispatches)
      document.getElementById('changes').innerHTML = changes(c.changes)
      document.getElementById('board').innerHTML = board(b.messages)
      stat.textContent = (p.peers || []).length + ' peer(s) · ' + (d.dispatches || []).length + ' dispatch(es) · updated ' + new Date().toLocaleTimeString()
    } catch (error) {
      stat.textContent = 'hub unavailable: ' + error.message
    }
  }
  tick()
  setInterval(tick, 2000)
</script>
</body></html>`
}

/**
 * Escape a string for HTML text and attribute context.
 * @param {unknown} value - text.
 * @returns {string} escaped text.
 */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[character]))
}
