'use strict';
// Admin panel for Podcast Studio — signed in with the host password (session cookie).
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mb = (b) => b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : (b / 1048576).toFixed(b > 104857600 ? 0 : 1) + ' MB';
const dur = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}h ${m}m` : `${m}m ${s % 60}s`; };

async function api(path, body, method) {
  const opts = { method: method || (body !== undefined ? 'POST' : 'GET'), headers: { 'x-admin': '1' }, credentials: 'same-origin' };
  if (body instanceof Blob) { opts.body = body; } else if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const r = await fetch(path, opts);
  let d = {}; try { d = await r.json(); } catch {}
  if (r.status === 401 && path !== '/api/admin/login') { showLogin(); throw new Error('Signed out'); }
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}

function applyAccent(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || '')) return;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const s = document.documentElement.style;
  s.setProperty('--accent', hex);
  s.setProperty('--accent-ink', 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.18 ? '#111209' : '#ffffff');
  s.setProperty('--accent-rgb', [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(','));
}

function flash(el, text, bad) { el.textContent = text; el.className = (bad ? 'err' : 'ok') + ' small'; clearTimeout(el._t); el._t = setTimeout(() => { el.textContent = ''; }, 6000); }

// ---------- sign in ----------
function showLogin() { $('#panel').hidden = true; $('#loginView').hidden = false; clearInterval(pollTimer); setTimeout(() => $('#pw').focus(), 50); }
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  try { await api('/api/admin/login', { password: $('#pw').value }); $('#pw').value = ''; start(); }
  catch (err) { $('#loginMsg').textContent = err.message; }
};
$('#logout').onclick = async () => { try { await api('/api/admin/logout', {}); } catch {} showLogin(); };

// ---------- panel ----------
let pollTimer = null, formFilled = false, last = null;
async function start() {
  $('#loginView').hidden = true; $('#panel').hidden = false;
  formFilled = false;
  await refresh();
  clearInterval(pollTimer); pollTimer = setInterval(refresh, 5000);
}

async function refresh() {
  let d; try { d = await api('/api/admin/status'); } catch { return; }
  last = d;
  const s = d.settings;
  document.title = s.roomName + ' · Admin'; $('#studioName').textContent = s.roomName;
  applyAccent(s.accent);
  if (!formFilled) fillForm(s);

  // status
  $('#statusPills').innerHTML = (d.live.active ? '<span class="pill red">● LIVE</span> ' : '') +
    (d.rec.active ? `<span class="pill ${d.rec.paused ? 'acc' : 'red'}">${d.rec.paused ? '❚❚ PAUSED' : '● RECORDING'}</span>` : '<span class="pill">Not recording</span>');
  const recFor = d.rec.active ? dur((Date.now() - d.rec.startedAt) / 1000) : '—';
  $('#stats').innerHTML = [
    [`${d.peers.length} / ${s.maxPeers}`, 'people in the room'],
    [recFor, 'current recording'],
    [d.media.kind ? esc(d.media.title || d.media.kind) : '—', 'shared media'],
    [`${d.server.memMb} MB`, `app memory · ${d.server.sysFreeMb} MB free of ${d.server.sysTotalMb}`],
    [dur(d.server.uptimeSec), 'app running for'],
  ].map(([b, t]) => `<div class="stat"><b>${b}</b><span>${t}</span></div>`).join('');
  if (d.disk) {
    const used = d.disk.total - d.disk.free, pct = Math.round((used / d.disk.total) * 100);
    $('#diskText').textContent = `Disk: ${mb(d.disk.free)} free of ${mb(d.disk.total)} · recordings ${mb(d.recordings.reduce((a, r) => a + r.bytes, 0))} · MP3 library ${mb(d.mediaBytes)}`;
    $('#diskBar').firstElementChild.style.width = pct + '%';
    $('#diskBar').classList.toggle('warn', d.disk.free < 2 * 1073741824);
  }
  $('#sessionActions').innerHTML =
    (d.live.active ? '<button class="btn danger" data-act="live-stop">■ End live stream</button>' : '') +
    (d.rec.active ? '<button class="btn danger" data-act="rec-stop">■ Stop recording</button>' : '') +
    (d.live.active ? `<a class="btn ghost" href="/listen" target="_blank" rel="noopener">Listen ↗</a><span class="small muted" style="align-self:center">Playback URL: ${esc(location.origin)}/live/stream.m3u8</span>` : '');

  // people
  $('#peopleList').innerHTML = d.peers.length ? d.peers.map((p) => `
    <div class="rowi"><span class="grow"><b>${esc(p.name)}</b> ${p.host ? '<span class="pill acc">HOST</span>' : ''}
      <span class="small muted">· joined ${dur((Date.now() - p.joinedAt) / 1000)} ago${p.mic === false ? ' · muted' : ''}</span></span>
      <button class="btn tiny" data-kick="${esc(p.id)}" data-name="${esc(p.name)}">Remove</button>
      <button class="btn tiny danger" data-block="${esc(p.id)}" data-name="${esc(p.name)}">Block</button></div>`).join('')
    : '<div class="small muted">Nobody is in the room right now.</div>';
  $('#banList').innerHTML = d.bans.length ? d.bans.map((b) => `
    <div class="rowi"><span class="grow">${esc(b.ip)} <span class="small muted">· ${b.minutesLeft} min left</span></span>
      <button class="btn tiny" data-unblock="${esc(b.ip)}">Unblock</button></div>`).join('') +
      (d.bans.length > 1 ? '<button class="btn tiny ghost" data-unblock-all="1">Unblock everyone</button>' : '')
    : '<div class="small muted">Nobody is blocked.</div>';

  // recordings
  const total = d.recordings.reduce((a, r) => a + r.bytes, 0);
  $('#recTotal').textContent = d.recordings.length ? `· ${d.recordings.length} session${d.recordings.length > 1 ? 's' : ''}, ${mb(total)}` : '';
  $('#recList').innerHTML = d.recordings.length ? d.recordings.map((r) => {
    const when = r.startedAt ? new Date(r.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : r.id;
    const length = r.stoppedAt ? dur((r.stoppedAt - r.startedAt - (r.pausedMs || 0)) / 1000) : 'in progress';
    const tracks = r.tracks.map((t) => `<a href="/rec/${encodeURIComponent(r.id)}/${encodeURIComponent(t.file)}?format=wav&level=1" download>${esc(t.name)}</a>`).join(' · ');
    return `<div class="rowi"><span class="grow"><b>${esc(when)}</b> ${r.active ? '<span class="pill red">LIVE</span>' : ''}
        <span class="small muted">· ${length} · ${r.tracks.length} track${r.tracks.length === 1 ? '' : 's'} · ${mb(r.bytes)}</span>
        <br><span class="small">WAV: ${tracks || '<span class="muted">no audio</span>'}${r.shared ? ` · <a href="/rec/${encodeURIComponent(r.id)}/shared-audio?format=wav&level=1" download>🎵 Shared audio</a>` : ''}${r.soundboard ? ` · <a href="/rec/${encodeURIComponent(r.id)}/soundboard?format=wav&level=1" download>🎛 Sound board</a>` : ''}</span>
        ${r.tracks.length ? `<br><span class="small">⬇ Download all: <a href="/rec/${encodeURIComponent(r.id)}/all.zip?format=wav&level=1" download data-zip>WAV zip</a> · <a href="/rec/${encodeURIComponent(r.id)}/all.zip?format=flac&level=1" download data-zip>FLAC zip</a></span>` : ''}</span>
      ${r.active ? '' : `<button class="btn tiny danger" data-del="${esc(r.id)}" data-when="${esc(when)}">Delete</button>`}</div>`;
  }).join('') : '<div class="small muted">No recordings yet.</div>';
}

// ---------- actions ----------
document.addEventListener('click', (e) => { if (e.target.closest('a[data-zip]')) alert('Preparing your zip. For a long session it can take a few minutes before the download starts — keep this page open.'); }, true);
document.addEventListener('click', async (e) => {
  const t = e.target.closest('button[data-kick],button[data-block],button[data-unblock],button[data-unblock-all],button[data-del],button[data-act]');
  if (!t) return;
  try {
    if (t.dataset.kick && confirm(`Remove ${t.dataset.name} from the room? Their audio so far is kept.`)) await api('/api/admin/kick', { id: t.dataset.kick });
    if (t.dataset.block && confirm(`Remove ${t.dataset.name} and block them for ${last.settings.banMinutes} minutes?`)) await api('/api/admin/kick', { id: t.dataset.block, block: true });
    if (t.dataset.unblock) await api('/api/admin/unblock', { ip: t.dataset.unblock });
    if (t.dataset.unblockAll) await api('/api/admin/unblock', { all: true });
    if (t.dataset.del && confirm(`Delete the recording from ${t.dataset.when}? This permanently removes every track in it.`)) {
      const r = await fetch('/api/recordings/' + encodeURIComponent(t.dataset.del), { method: 'DELETE', headers: { 'x-admin': '1' } });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Delete failed');
    }
    if (t.dataset.act === 'live-stop' && confirm('End the live stream now? Recording keeps going.')) await api('/api/admin/live/stop', {});
    if (t.dataset.act === 'rec-stop' && confirm('Stop recording for everyone? This also ends the live stream if it\'s on.')) await api('/api/admin/rec/stop', {});
  } catch (err) { alert(err.message); }
  refresh();
});

// ---------- settings ----------
const form = $('#settingsForm');
function fillForm(s) {
  form.roomName.value = s.roomName; form.accent.value = s.accent; $('#colorPick').value = s.accent;
  form.roomPassword.value = s.roomPassword; form.adminPassword.value = '';
  form.maxPeers.value = s.maxPeers; form.banMinutes.value = s.banMinutes; form.maxMp3Mb.value = s.maxMp3Mb; form.liveDelaySec.value = s.liveDelaySec;
  formFilled = true;
}
$('#colorPick').addEventListener('input', () => { form.accent.value = $('#colorPick').value; applyAccent($('#colorPick').value); });
form.accent.addEventListener('input', () => { if (/^#[0-9a-f]{6}$/i.test(form.accent.value)) { $('#colorPick').value = form.accent.value; applyAccent(form.accent.value); } });
form.onsubmit = async (e) => {
  e.preventDefault();
  const s = last.settings;
  const body = {};
  if (form.roomName.value.trim() !== s.roomName) body.roomName = form.roomName.value.trim();
  if (form.accent.value.toLowerCase() !== s.accent.toLowerCase()) body.accent = form.accent.value;
  if (form.roomPassword.value !== s.roomPassword) {
    if (!form.roomPassword.value && !confirm('Remove the room password? Anyone with the link could join and download recordings.')) return;
    body.roomPassword = form.roomPassword.value;
  }
  if (form.adminPassword.value) body.adminPassword = form.adminPassword.value;
  for (const k of ['maxPeers', 'banMinutes', 'maxMp3Mb', 'liveDelaySec']) if (String(form[k].value) !== String(s[k])) body[k] = form[k].value;
  if (!Object.keys(body).length) return flash($('#settingsMsg'), 'Nothing changed.');
  try {
    await api('/api/admin/settings', body);
    flash($('#settingsMsg'), 'Saved ✓ — changes are live now.' + (body.roomPassword !== undefined ? ' Share the new room password with your guests.' : ''));
    formFilled = false; refresh();
  } catch (err) { flash($('#settingsMsg'), err.message, true); }
};

// ---------- logo ----------
function reloadLogos() { const v = Date.now(); document.querySelectorAll('img[src^="/brand/logo"]').forEach((i) => { i.src = '/brand/logo?v=' + v; }); }
$('#logoFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  flash($('#logoMsg'), 'Uploading…');
  try {
    const r = await fetch('/api/admin/logo', { method: 'POST', headers: { 'x-admin': '1', 'x-filename': f.name, 'Content-Type': 'application/octet-stream' }, body: f });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Upload failed');
    reloadLogos(); flash($('#logoMsg'), 'New logo is live ✓ (guests may need to refresh)');
  } catch (err) { flash($('#logoMsg'), err.message, true); }
});
$('#logoReset').onclick = async () => {
  if (!confirm('Switch back to the built-in logo?')) return;
  try { await api('/api/admin/logo/reset', {}); reloadLogos(); flash($('#logoMsg'), 'Back to the built-in logo ✓'); }
  catch (err) { flash($('#logoMsg'), err.message, true); }
};

// ---------- boot ----------
fetch('/api/config').then((r) => r.json()).then((c) => { applyAccent(c.accent); $('#loginTitle').textContent = c.roomName + ' · Admin'; document.title = c.roomName + ' · Admin'; }).catch(() => {});
api('/api/admin/status').then(() => start()).catch(() => showLogin());
