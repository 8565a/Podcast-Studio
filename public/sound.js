'use strict';
// Sound board: big buttons that play a sound for everyone in the studio, into the live stream,
// and onto the recording's "Sound board" track. Signed in with the host password.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch {} } };
const COLORS = ['#8a9a4b', '#c0392b', '#d9822b', '#d4a017', '#2e86c1', '#7d3c98', '#17a589', '#5d6d7e'];

let sounds = [], editing = false, editId = null, pickedColor = COLORS[0], previewAudio = null;
const local = new Map(); // id -> preloaded audio for "also play on this device"

async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'x-admin': '1', ...(opts.headers || {}) } });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 && !path.endsWith('/login')) { showLogin(); throw new Error('Signed out'); }
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}
const postJson = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

function applyAccent(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || '')) return;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  document.documentElement.style.setProperty('--accent', hex);
  document.documentElement.style.setProperty('--accent-ink', 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.18 ? '#111209' : '#ffffff');
}
let toastT;
function toast(msg) {
  let t = $('.toast-lite'); if (!t) { t = document.createElement('div'); t.className = 'toast-lite'; document.body.append(t); }
  t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2500);
}

// ---------- sign in ----------
function showLogin() { $('#board').hidden = true; $('#loginView').hidden = false; clearInterval(pollT); setTimeout(() => $('#pw').focus(), 50); }
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  try { await postJson('/api/admin/login', { password: $('#pw').value }); $('#pw').value = ''; start(); }
  catch (err) { $('#loginMsg').textContent = err.message; }
};
$('#signOut').onclick = async () => { try { await postJson('/api/admin/logout'); } catch {} showLogin(); };

// ---------- board ----------
let pollT = null;
async function start() {
  $('#loginView').hidden = true; $('#board').hidden = false;
  await refresh();
  clearInterval(pollT); pollT = setInterval(refresh, 5000);
}
async function refresh() {
  let d; try { d = await api('/api/admin/sound/list'); } catch { return; }
  const changed = JSON.stringify(d.sounds) !== JSON.stringify(sounds);
  sounds = d.sounds;
  const st = $('#status');
  if (d.rec.active && d.rec.paused) { st.className = 'pill acc'; st.textContent = '❚❚ RECORDING PAUSED — sounds play but aren\'t recorded'; }
  else if (d.rec.active) { st.className = 'pill red'; st.textContent = d.live ? '● LIVE + RECORDING' : '● RECORDING'; }
  else { st.className = 'pill'; st.textContent = d.peers ? `Not recording · ${d.peers} in the studio` : 'Nobody in the studio yet'; }
  if (changed) render();
}
function render() {
  const pads = $('#pads');
  if (!sounds.length && !editing) {
    pads.innerHTML = '<div class="empty" style="grid-column:1/-1">No buttons yet. Click <b>✏️ Edit buttons</b>, then <b>＋ Add sound</b>.</div>';
    return;
  }
  pads.innerHTML = sounds.map((s, i) => `
    <button class="pad" data-id="${esc(s.id)}" style="--c:${esc(s.color)}" title="${esc(s.label)}${i < 9 ? ` (key ${i + 1})` : ''}">
      ${i < 9 && !editing ? `<span class="key">${i + 1}</span>` : ''}
      ${editing ? '<span class="edit-tag">Edit</span>' : ''}
      ${s.emoji ? `<span class="emo">${esc(s.emoji)}</span>` : ''}
      <span class="lbl">${esc(s.label)}</span>
    </button>`).join('') + (editing ? '<button class="pad add" id="addPad"><span class="emo">＋</span><span class="lbl">Add sound</span></button>' : '');
  // keep a local copy ready for "also play on this device"
  for (const s of sounds) if (!local.has(s.id) || local.get(s.id).dataset.file !== s.file) { const a = new Audio('/sfx/' + s.file); a.preload = 'auto'; a.dataset.file = s.file; local.set(s.id, a); }
}

async function press(id) {
  const s = sounds.find((x) => x.id === id); if (!s) return;
  const el = document.querySelector(`.pad[data-id="${CSS.escape(id)}"]`);
  if (el) { el.classList.remove('hit'); void el.offsetWidth; el.classList.add('hit'); }
  if ($('#localPlay').checked) { const a = local.get(id); if (a) { a.currentTime = 0; a.volume = Math.min(1, s.volume); a.play().catch(() => {}); } }
  try {
    const r = await api('/api/admin/sound/play?id=' + encodeURIComponent(id), { method: 'POST' });
    if (!r.recorded) toast(`▶ ${s.label} — played in the studio (not recording)`);
  } catch (e) { toast(e.message); }
}
async function stopAll() {
  for (const a of local.values()) { a.pause(); a.currentTime = 0; }
  try { await api('/api/admin/sound/stop', { method: 'POST' }); toast('■ Stopped all sounds'); } catch (e) { toast(e.message); }
}

$('#pads').addEventListener('click', (e) => {
  if (e.target.closest('#addPad')) return openDialog(null);
  const pad = e.target.closest('.pad[data-id]'); if (!pad) return;
  if (editing) openDialog(pad.dataset.id); else press(pad.dataset.id);
});
$('#stopAll').onclick = stopAll;
$('#editToggle').onclick = () => {
  editing = !editing;
  $('#editToggle').classList.toggle('on', editing);
  $('#editToggle').textContent = editing ? '✓ Done editing' : '✏️ Edit buttons';
  $('#hint').textContent = editing ? 'Click a button to change it, or ＋ to add one.' : 'Keys 1–9 press the first nine buttons. Space stops everything.';
  render();
};
$('#localPlay').checked = store.get('sb.local') === '1';
$('#localPlay').onchange = () => store.set('sb.local', $('#localPlay').checked ? '1' : '0');
document.addEventListener('keydown', (e) => {
  if ($('#board').hidden || editing || $('#soundDialog').open || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
  if (/^[1-9]$/.test(e.key) && sounds[+e.key - 1]) { e.preventDefault(); press(sounds[+e.key - 1].id); }
  if (e.key === ' ' || e.key === 'Escape') { e.preventDefault(); stopAll(); }
});

// ---------- add / edit dialog ----------
function drawSwatches() {
  $('#swatches').innerHTML = COLORS.map((c) => `<button type="button" class="swatch${c === pickedColor ? ' sel' : ''}" data-c="${c}" style="background:${c}" aria-label="Color ${c}"></button>`).join('') +
    `<input type="color" id="fColor" value="${pickedColor}" title="Any color">`;
}
$('#swatches').addEventListener('click', (e) => { const b = e.target.closest('[data-c]'); if (b) { pickedColor = b.dataset.c; drawSwatches(); } });
$('#swatches').addEventListener('input', (e) => { if (e.target.id === 'fColor') { pickedColor = e.target.value; document.querySelectorAll('.swatch').forEach((x) => x.classList.remove('sel')); } });
$('#fVol').oninput = () => { $('#fVolTxt').textContent = $('#fVol').value + '%'; };
$('#fFile').onchange = () => { const f = $('#fFile').files[0]; if (f && !$('#fLabel').value) $('#fLabel').value = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, 40); };

function openDialog(id) {
  editId = id; const s = sounds.find((x) => x.id === id);
  $('#dlgTitle').textContent = s ? `Edit “${s.label}”` : 'Add a sound';
  $('#fFile').value = ''; $('#fFileNote').textContent = s ? 'Leave empty to keep the current sound.' : 'MP3, WAV, OGG, M4A, AAC or FLAC, up to 25 MB.';
  $('#fLabel').value = s ? s.label : ''; $('#fEmoji').value = s ? s.emoji : '';
  pickedColor = s ? s.color : COLORS[sounds.length % COLORS.length]; drawSwatches();
  $('#fVol').value = Math.round((s ? s.volume : 1) * 100); $('#fVol').oninput();
  $('#dlgEditOnly').hidden = !s; $('#dlgErr').textContent = '';
  $('#soundDialog').showModal();
}
$('#dlgPreview').onclick = () => {
  if (previewAudio) previewAudio.pause();
  const f = $('#fFile').files[0]; const s = sounds.find((x) => x.id === editId);
  const src = f ? URL.createObjectURL(f) : s ? '/sfx/' + s.file : null; if (!src) return;
  previewAudio = new Audio(src); previewAudio.volume = Math.min(1, $('#fVol').value / 100); previewAudio.play().catch(() => {});
};
$('#dlgSave').onclick = async () => {
  const f = $('#fFile').files[0];
  const meta = { label: $('#fLabel').value.trim() || 'Sound', emoji: $('#fEmoji').value.trim(), color: pickedColor, volume: $('#fVol').value / 100 };
  $('#dlgSave').disabled = true; $('#dlgErr').textContent = f ? 'Uploading…' : '';
  try {
    if (!editId) {
      if (!f) throw new Error('Choose a sound file.');
      await api('/api/admin/sound/add', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-filename': f.name, 'x-meta': encodeURIComponent(JSON.stringify(meta)) }, body: f });
    } else {
      await postJson('/api/admin/sound/update?id=' + encodeURIComponent(editId), meta);
      if (f) await api('/api/admin/sound/update?id=' + encodeURIComponent(editId), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-filename': f.name }, body: f });
    }
    $('#soundDialog').close(); if (previewAudio) previewAudio.pause();
    sounds = []; await refresh();
  } catch (e) { $('#dlgErr').textContent = e.message; }
  $('#dlgSave').disabled = false;
};
async function move(dir) { try { await api(`/api/admin/sound/move?id=${encodeURIComponent(editId)}&dir=${dir}`, { method: 'POST' }); sounds = []; await refresh(); } catch (e) { $('#dlgErr').textContent = e.message; } }
$('#dlgLeft').onclick = () => move('left');
$('#dlgRight').onclick = () => move('right');
$('#dlgDelete').onclick = async () => {
  const s = sounds.find((x) => x.id === editId);
  if (!confirm(`Delete the “${s.label}” button? Recordings that already used it keep their copy.`)) return;
  try { await api('/api/admin/sound/delete?id=' + encodeURIComponent(editId), { method: 'POST' }); $('#soundDialog').close(); sounds = []; await refresh(); }
  catch (e) { $('#dlgErr').textContent = e.message; }
};

// ---------- boot ----------
fetch('/api/config').then((r) => r.json()).then((c) => { applyAccent(c.accent); $('#studioName').textContent = c.roomName; document.title = c.roomName + ' · Sound board'; }).catch(() => {});
api('/api/admin/sound/list').then(() => start()).catch(() => showLogin());
