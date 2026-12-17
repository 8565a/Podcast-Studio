'use strict';
/* Podcast Studio client
 * - WebRTC mesh (each person connects directly to everyone else)
 * - Each person's own mic is recorded locally with MediaRecorder and uploaded
 *   in 2 s chunks -> one clean track per person, unaffected by network glitches
 * - Shared YouTube / audio playback synced against the server clock
 */
const $ = (s) => document.querySelector(s);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
};
const rid = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');

let cfg = { roomName: 'Podcast Studio', needsKey: false, maxPeers: 5, ffmpeg: false };
let roomKey = store.get('ps.key') || '';
const me = { id: null, name: '', mic: true, cam: true, admin: false };
let localStream = null;   // mic + (optional) camera
let camTrack = null;
let es = null;
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
const peers = new Map();  // id -> { id, name, pc, pending, stream, tile, initiator, videoSender, mic, cam }
let clockOffset = 0;
const serverNow = () => Date.now() + clockOffset;
let joined = false;

// ---------- network helpers ----------
function headers(extra = {}) { return roomKey ? { 'x-room-key': roomKey, ...extra } : extra; }
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify({ from: me.id, ...body }) });
  let data = {}; try { data = await r.json(); } catch {}
  if (!r.ok) throw Object.assign(new Error(data.error || r.statusText), { status: r.status });
  return data;
}
const withKey = (url) => roomKey ? url + (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(roomKey) : url;

async function syncClock() {
  let best = null;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    try {
      const r = await fetch('/api/time', { cache: 'no-store' });
      const { t } = await r.json();
      const rtt = performance.now() - t0;
      const off = t + rtt / 2 - Date.now();
      if (!best || rtt < best.rtt) best = { rtt, off };
    } catch {}
  }
  if (best) clockOffset = best.off;
}

let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// ---------- audio level meters ----------
let audioCtx = null;
const meters = new Map(); // key -> { analyser, data, el }
function ensureAudioCtx() {
  if (!audioCtx) { try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch {} }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
function watchLevel(key, stream, onLevel) {
  const ctx = ensureAudioCtx(); if (!ctx || !stream.getAudioTracks().length) return;
  unwatchLevel(key);
  try {
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser(); analyser.fftSize = 512;
    src.connect(analyser);
    meters.set(key, { src, analyser, data: new Uint8Array(analyser.fftSize), onLevel });
  } catch {}
}
function unwatchLevel(key) { const m = meters.get(key); if (m) { try { m.src.disconnect(); } catch {} meters.delete(key); } }
setInterval(() => {
  for (const m of meters.values()) {
    m.analyser.getByteTimeDomainData(m.data);
    let sum = 0; for (const v of m.data) { const x = (v - 128) / 128; sum += x * x; }
    m.onLevel(Math.sqrt(sum / m.data.length));
  }
}, 120);

// ---------- local media ----------
function audioConstraints() {
  const hp = $('#headphones').checked;
  // With headphones there's no speaker echo to cancel, so echo cancelling and auto-gain
  // (which both colour the voice) can go. Noise suppression is its own choice — it's what tames fan noise live.
  return { echoCancellation: !hp, noiseSuppression: $('#noiseSup').checked, autoGainControl: !hp, channelCount: 1, sampleRate: 48000 };
}
const videoConstraints = { width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 30, max: 30 } };
function tuneCam(t) { if (t && 'contentHint' in t) t.contentHint = 'motion'; return t; } // favour smooth motion over crisp detail

async function getLocalMedia(withCam) {
  if (localStream) localStream.getTracks().forEach((t) => t.stop());
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(), video: withCam ? videoConstraints : false });
  } catch (e) {
    if (!withCam) throw e;
    stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints(), video: false }); // no camera available
    toast('No camera found — joining with audio only.');
  }
  localStream = stream;
  camTrack = tuneCam(stream.getVideoTracks()[0] || null);
  return stream;
}

async function startPreview() {
  const msg = $('#lobbyMsg');
  try {
    await getLocalMedia($('#camOnJoin').checked);
    msg.textContent = '';
    $('#previewVideo').srcObject = camTrack ? new MediaStream([camTrack]) : null;
    $('#previewEmpty').hidden = !!camTrack;
    watchLevel('preview', localStream, (lvl) => { $('#previewMeter').style.width = Math.min(100, lvl * 400) + '%'; });
  } catch (e) {
    msg.textContent = 'Could not open your microphone: ' + (e.message || e.name) + '. Allow mic access in your browser and reload.';
  }
}

// ---------- tiles ----------
function makeTile(id, name, local) {
  const el = document.createElement('div');
  el.className = 'tile' + (local ? ' local' : '');
  el.innerHTML = `<video autoplay playsinline ${local ? 'muted' : ''}></video><div class="avatar" hidden></div><div class="label"><span class="mic"></span><span class="nm"></span></div><div class="state" hidden></div>${local ? '' : '<button class="kick btn tiny" title="Remove from the room">Remove</button>'}`;
  const kb = el.querySelector('.kick');
  if (kb) { kb.hidden = !me.admin; kb.onclick = () => kickPeer(id); }
  el.querySelector('.nm').textContent = local ? name + ' (you)' : name;
  el.querySelector('.avatar').textContent = (name || '?').trim().charAt(0).toUpperCase();
  el.dataset.id = id;
  $('#grid').appendChild(el);
  return el;
}
function setTileState(tile, { mic, cam, status }) {
  if (!tile) return;
  if (mic !== undefined) tile.querySelector('.mic').textContent = mic ? '' : '🔇';
  if (cam !== undefined) { tile.querySelector('.avatar').hidden = !!cam; }
  if (status !== undefined) { const s = tile.querySelector('.state'); s.hidden = !status; s.textContent = status || ''; }
}
function updateCount() {
  const n = peers.size + (joined ? 1 : 0);
  $('#peopleCount').textContent = `${n} / ${cfg.maxPeers} in room`;
}
let localTile = null;

// ---------- WebRTC ----------
function createPeer(id, name, initiator, state = {}) {
  closePeer(id);
  const pc = new RTCPeerConnection({ iceServers });
  const p = { id, name, pc, pending: [], stream: new MediaStream(), initiator, videoSender: null, mic: state.mic !== false, cam: state.cam !== false };
  p.tile = makeTile(id, name, false);
  setTileState(p.tile, { mic: p.mic, cam: p.cam, status: 'connecting…' });
  const video = p.tile.querySelector('video');
  video.srcObject = p.stream;
  peers.set(id, p);
  updateCount();

  pc.onicecandidate = (e) => { if (e.candidate) signal(id, { type: 'candidate', candidate: e.candidate }); };
  pc.ontrack = (e) => {
    p.stream.addTrack(e.track);
    video.srcObject = p.stream;
    video.play().catch(() => {});
    if (e.track.kind === 'audio') watchLevel(id, p.stream, (lvl) => p.tile.classList.toggle('speaking', lvl > 0.04));
  };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === 'connected') { setTileState(p.tile, { status: '' }); retuneAllVideo(); }
    else if (s === 'disconnected') setTileState(p.tile, { status: 'reconnecting…' });
    else if (s === 'failed') {
      setTileState(p.tile, { status: 'connection failed — retrying' });
      if (p.initiator) makeOffer(p, true);
    }
  };

  if (initiator) {
    const mic = localStream.getAudioTracks()[0];
    pc.addTransceiver(mic, { direction: 'sendrecv', streams: [localStream] });
    const vt = pc.addTransceiver(camTrack && me.cam ? camTrack : 'video', { direction: 'sendrecv', streams: [localStream] });
    p.videoSender = vt.sender;
    makeOffer(p, false);
  }
  return p;
}

async function makeOffer(p, iceRestart) {
  try {
    const offer = await p.pc.createOffer({ iceRestart });
    await p.pc.setLocalDescription(offer);
    signal(p.id, { type: 'offer', sdp: p.pc.localDescription });
  } catch (e) { console.warn('offer failed', e); }
}

async function attachLocalAsAnswerer(p) {
  for (const t of p.pc.getTransceivers()) {
    const kind = t.receiver.track && t.receiver.track.kind;
    if (kind === 'audio' && !t.sender.track) { await t.sender.replaceTrack(localStream.getAudioTracks()[0]); t.direction = 'sendrecv'; }
    if (kind === 'video' && !p.videoSender) { await t.sender.replaceTrack(camTrack && me.cam ? camTrack : null); t.direction = 'sendrecv'; p.videoSender = t.sender; }
  }
}

// Every person sends a separate video stream to each other person, so the per-stream budget
// shrinks as the room fills. When bandwidth is tight, keep 30 fps and lower the sharpness
// instead of dropping frames — dropped frames are what look choppy.
function videoBudget() { const n = peers.size; return n <= 1 ? 1_800_000 : n === 2 ? 1_200_000 : n === 3 ? 900_000 : 700_000; }
async function capVideoBitrate(p) {
  const s = p.videoSender; if (!s || !s.getParameters) return;
  try {
    const params = s.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = videoBudget();
    params.encodings[0].maxFramerate = 30;
    params.degradationPreference = 'maintain-framerate';
    await s.setParameters(params);
  } catch {}
}
function retuneAllVideo() { for (const p of peers.values()) if (p.pc.connectionState === 'connected') capVideoBitrate(p); }

async function onSignal({ from, data }) {
  let p = peers.get(from);
  try {
    if (data.type === 'offer') {
      if (!p) p = createPeer(from, '…', false);
      await p.pc.setRemoteDescription(data.sdp);
      await attachLocalAsAnswerer(p);
      const answer = await p.pc.createAnswer();
      await p.pc.setLocalDescription(answer);
      signal(from, { type: 'answer', sdp: p.pc.localDescription });
      flushCandidates(p);
    } else if (data.type === 'answer' && p) {
      await p.pc.setRemoteDescription(data.sdp);
      flushCandidates(p);
    } else if (data.type === 'candidate' && p) {
      if (p.pc.remoteDescription) await p.pc.addIceCandidate(data.candidate).catch(() => {});
      else p.pending.push(data.candidate);
    }
  } catch (e) { console.warn('signal error', e); }
}
function flushCandidates(p) { for (const c of p.pending.splice(0)) p.pc.addIceCandidate(c).catch(() => {}); }
function signal(to, data) { post('/api/signal', { to, data }).catch(() => {}); }

function closePeer(id) {
  const p = peers.get(id); if (!p) return;
  try { p.pc.close(); } catch {}
  unwatchLevel(id);
  p.tile.remove();
  peers.delete(id);
  updateCount();
  retuneAllVideo(); // fewer people -> more bandwidth for each video
}

// ---------- events from server ----------
function connectEvents() {
  if (es) es.close();
  es = new EventSource(withKey('/api/events?name=' + encodeURIComponent(me.name)));
  es.addEventListener('hello', (e) => {
    const d = JSON.parse(e.data);
    for (const id of [...peers.keys()]) closePeer(id); // fresh start (also after reconnects)
    me.id = d.id; me.admin = !!d.admin; iceServers = d.iceServers;
    clockOffset = d.serverTime - Date.now(); syncClock();
    for (const p of d.peers) createPeer(p.id, p.name, true, p);
    sendState();
    applyMedia(d.media);
    applyRec(d.rec, true);
    applyLive(d.live, true);
    setListeners(d.listeners || { count: 0, list: [] });
    loadSounds(d.sounds || []);
    updateCount();
  });
  es.addEventListener('join', (e) => {
    const d = JSON.parse(e.data);
    if (!peers.has(d.id)) createPeer(d.id, d.name, false);
    const p = peers.get(d.id);
    p.name = d.name; p.tile.querySelector('.nm').textContent = d.name;
    p.tile.querySelector('.avatar').textContent = d.name.charAt(0).toUpperCase();
    chatLine(null, `${d.name} joined`);
  });
  es.addEventListener('leave', (e) => {
    const d = JSON.parse(e.data); const p = peers.get(d.id);
    if (p) chatLine(null, d.removedBy ? `${p.name} was removed by ${d.removedBy}` : `${p.name} left`);
    closePeer(d.id);
  });
  es.addEventListener('kicked', (e) => {
    const d = JSON.parse(e.data);
    if (es) { es.close(); es = null; }
    const wasRecording = !!(recorder && recorder.state !== 'inactive');
    leaveRoom(d.banned
      ? `You were removed from this room. You can try again in ${d.minutes} minute${d.minutes === 1 ? '' : 's'}.`
      : `${d.by} removed you from the room${d.minutes ? ` — you can rejoin in ${d.minutes} minutes.` : ' — thanks for joining!'}${wasRecording ? ' Your recorded audio is saved.' : ''}`);
    if (invitedBy) { // a listener who was brought on air goes back to listening
      const a = document.createElement('a'); a.href = '/listen'; a.textContent = ' Back to listening →'; $('#lobbyMsg').append(a);
      const back = setInterval(() => { if (!uploadCtxs.size) { clearInterval(back); setTimeout(() => { location.href = '/listen'; }, 3000); } }, 1000);
    }
  });
  es.addEventListener('signal', (e) => onSignal(JSON.parse(e.data)));
  es.addEventListener('peerstate', (e) => {
    const d = JSON.parse(e.data); const p = peers.get(d.id); if (!p) return;
    p.mic = d.mic; p.cam = d.cam; setTileState(p.tile, { mic: d.mic, cam: d.cam });
  });
  es.addEventListener('media', (e) => { const d = JSON.parse(e.data); applyMedia(d); });
  es.addEventListener('rec', (e) => applyRec(JSON.parse(e.data), false));
  es.addEventListener('live', (e) => applyLive(JSON.parse(e.data), false));
  es.addEventListener('sounds', (e) => loadSounds(JSON.parse(e.data)));
  es.addEventListener('sfx', (e) => playSfx(JSON.parse(e.data)));
  es.addEventListener('sfx-stop', () => stopSfx());
  es.addEventListener('config', (e) => { // changed in the admin panel
    const c = JSON.parse(e.data); cfg = { ...cfg, ...c };
    document.title = c.roomName; $('#roomTitle').textContent = c.roomName; $('#roomTitle2').textContent = c.roomName;
    applyAccent(c.accent); updateCount();
    const v = Date.now(); document.querySelectorAll('img[src^="/brand/logo"]').forEach((i) => { i.src = '/brand/logo?v=' + v; });
  });
  es.addEventListener('recordings', () => refreshRecordings());
  es.addEventListener('library', (e) => renderLibrary(JSON.parse(e.data)));
  es.addEventListener('chat', (e) => { const d = JSON.parse(e.data); chatLine(d.name, d.text, d); });
  es.addEventListener('chat-system', (e) => chatLine(null, JSON.parse(e.data).text));
  es.addEventListener('listeners', (e) => setListeners(JSON.parse(e.data)));
  es.addEventListener('full', () => {
    es.close(); es = null;
    leaveRoom(`The room is full (${cfg.maxPeers} people max). Try again when someone leaves.`);
  });
  es.onerror = () => {
    if (!joined) return;
    for (const p of peers.values()) setTileState(p.tile, { status: 'reconnecting…' });
  };
}

function kickPeer(id) {
  const p = peers.get(id); if (!p) return;
  const dlg = $('#kickDialog');
  $('#kickName').textContent = p.name;
  dlg.dataset.target = id;
  dlg.showModal();
}
$('#kickDialog').addEventListener('close', async () => {
  const dlg = $('#kickDialog'); const choice = dlg.returnValue; dlg.returnValue = '';
  if (choice !== 'remove' && choice !== 'block') return;
  try { await post('/api/kick', { target: dlg.dataset.target, block: choice === 'block' }); }
  catch (e) { toast(e.message); }
});

function sendState() { if (me.id) post('/api/state', { mic: me.mic, cam: me.cam }).catch(() => {}); }

// ---------- join / leave ----------
async function join() {
  const name = $('#nameInput').value.trim();
  const msg = $('#lobbyMsg');
  if (!name) { msg.textContent = 'Enter your name first.'; $('#nameInput').focus(); return; }
  if (cfg.needsKey && !invitedBy) roomKey = $('#keyInput').value;
  $('#joinBtn').disabled = true; msg.textContent = '';
  try {
    const r = await fetch('/api/library', { headers: headers() });
    if (r.status === 401) { msg.textContent = 'Wrong room password.'; return; }
    store.set('ps.name', name); if (cfg.needsKey && !invitedBy) store.set('ps.key', roomKey);
    if (!localStream) await getLocalMedia($('#camOnJoin').checked);
    ensureAudioCtx();
    prepareRecordingAudio();
    store.set('ps.quality', $('#quality').value);
    unwatchLevel('preview');
    me.name = name; me.mic = true; me.cam = !!camTrack && $('#camOnJoin').checked;
    if (camTrack && !me.cam) { camTrack.stop(); localStream.removeTrack(camTrack); camTrack = null; }

    $('#lobby').hidden = true; $('#studio').hidden = false; joined = true;
    localTile = makeTile('me', name, true);
    localTile.querySelector('video').srcObject = camTrack ? new MediaStream([camTrack]) : null;
    setTileState(localTile, { mic: true, cam: me.cam });
    watchLevel('me', localStream, (lvl) => localTile.classList.toggle('speaking', me.mic && lvl > 0.04));
    updateButtons();
    renderLibrary(await r.json());
    refreshRecordings();
    await syncClock();
    connectEvents();
  } catch (e) {
    msg.textContent = 'Could not join: ' + (e.message || e);
  } finally { $('#joinBtn').disabled = false; }
}

async function leaveRoom(message) {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  if (es) { es.close(); es = null; }
  for (const id of [...peers.keys()]) closePeer(id);
  unwatchLevel('me');
  if (localTile) { localTile.remove(); localTile = null; }
  applyMedia({ kind: null });
  joined = false; me.id = null;
  $('#studio').hidden = true; $('#lobby').hidden = false;
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; camTrack = null; }
  await startPreview();
  if (message) $('#lobbyMsg').textContent = message;
  if (pendingUploads() > 0) toast('Finishing your audio upload in the background — keep this tab open for a moment.', 6000);
}

// ---------- mic / camera buttons ----------
function updateButtons() {
  const mb = $('#micBtn'), cb = $('#camBtn');
  mb.setAttribute('aria-pressed', String(me.mic)); mb.textContent = me.mic ? '🎙 Mic' : '🔇 Muted';
  cb.setAttribute('aria-pressed', String(me.cam)); cb.textContent = me.cam ? '📷 Camera' : '📷 Camera off';
}
$('#micBtn').onclick = () => {
  me.mic = !me.mic;
  localStream.getAudioTracks().forEach((t) => { t.enabled = me.mic; });
  updateRecTrack(); // recording keeps running (silence while muted) so tracks stay aligned
  setTileState(localTile, { mic: me.mic }); updateButtons(); sendState();
};
$('#camBtn').onclick = async () => {
  if (me.cam) {
    me.cam = false;
    for (const p of peers.values()) if (p.videoSender) p.videoSender.replaceTrack(null).catch(() => {});
    if (camTrack) { camTrack.stop(); localStream.removeTrack(camTrack); camTrack = null; }
    localTile.querySelector('video').srcObject = null;
  } else {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: videoConstraints });
      camTrack = tuneCam(s.getVideoTracks()[0]); localStream.addTrack(camTrack);
      for (const p of peers.values()) if (p.videoSender) p.videoSender.replaceTrack(camTrack).catch(() => {});
      localTile.querySelector('video').srcObject = new MediaStream([camTrack]);
      me.cam = true;
    } catch (e) { toast('Could not start camera: ' + (e.message || e.name)); }
  }
  setTileState(localTile, { cam: me.cam }); updateButtons(); sendState();
};
$('#leaveBtn').onclick = () => {
  if (recState.active && !confirm('Recording is running. Leave anyway? Your track so far is saved.')) return;
  leaveRoom();
};

// ---------- recording ----------
let recState = { active: false };
let recorder = null;
let recCtx = null;
const uploadCtxs = new Set();

function pickMime() {
  for (const m of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm']) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}
// ---------- crash-safe audio ----------
// Every 2-second chunk is written to this computer's disk (IndexedDB) before it's uploaded, and
// removed once the server has it. If the browser, computer or power dies before a chunk is
// uploaded, it's still on disk — next time the studio page is opened, it's uploaded automatically.
const disk = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((resolve) => {
    try {
      const req = indexedDB.open('podcast-studio-audio', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('chunks', { keyPath: ['track', 'seq'] });
        db.createObjectStore('tracks', { keyPath: 'track' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  }));
  const run = async (stores, mode, fn) => {
    const db = await open(); if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(stores, mode); let out = null;
        Promise.resolve(fn(tx)).then((v) => { out = v; });
        tx.oncomplete = () => resolve(out); tx.onerror = () => resolve(null); tx.onabort = () => resolve(null);
      } catch { resolve(null); }
    });
  };
  const all = (store) => new Promise((resolve) => { const r = store.getAll(); r.onsuccess = () => resolve(r.result || []); r.onerror = () => resolve([]); });
  return {
    saveTrack: (ctx) => run(['tracks'], 'readwrite', (tx) => tx.objectStore('tracks').put({ track: ctx.track, session: ctx.session, name: ctx.name, mime: ctx.mime, offset: ctx.offset, lastSeen: Date.now() })),
    saveChunk: (ctx, item) => run(['chunks', 'tracks'], 'readwrite', (tx) => {
      tx.objectStore('chunks').put({ track: ctx.track, seq: item.seq, blob: item.blob });
      const t = tx.objectStore('tracks'); const g = t.get(ctx.track);
      g.onsuccess = () => { if (g.result) { g.result.lastSeen = Date.now(); t.put(g.result); } };
    }),
    dropChunk: (track, seq) => run(['chunks'], 'readwrite', (tx) => tx.objectStore('chunks').delete([track, seq])),
    dropTrack: (track) => run(['chunks', 'tracks'], 'readwrite', (tx) => {
      tx.objectStore('tracks').delete(track);
      tx.objectStore('chunks').delete(IDBKeyRange.bound([track, -Infinity], [track, Infinity]));
    }),
    leftovers: () => run(['chunks', 'tracks'], 'readonly', (tx) => Promise.all([all(tx.objectStore('tracks')), all(tx.objectStore('chunks'))]).then(([tracks, chunks]) => ({ tracks, chunks }))),
  };
})();

function enqueueChunk(ctx, blob) {
  const item = { seq: ctx.seq++, blob };
  item.saved = disk.saveChunk(ctx, item);
  ctx.queue.push(item);
  pump(ctx);
}

// On page load: upload anything left over from a session that ended abruptly
const recoveredTracks = new Set();
let recoverTimer = null;
async function recoverLeftovers() {
  const got = await disk.leftovers(); if (!got) return;
  const byTrack = new Map();
  for (const c of got.chunks) { if (!byTrack.has(c.track)) byTrack.set(c.track, []); byTrack.get(c.track).push(c); }
  const mine = new Set([...uploadCtxs].map((c) => c.track));
  for (const t of got.tracks) {
    if (recoveredTracks.has(t.track) || mine.has(t.track)) continue;
    const age = Date.now() - (t.lastSeen || 0);
    if (age < 15000) { // touched very recently: maybe another open tab is still recording it — check again shortly
      clearTimeout(recoverTimer); recoverTimer = setTimeout(recoverLeftovers, 15500 - age);
      continue;
    }
    recoveredTracks.add(t.track);
    const chunks = (byTrack.get(t.track) || []).sort((a, b) => a.seq - b.seq);
    const ctx = { session: t.session, track: t.track, name: t.name, mime: t.mime, offset: t.offset,
      seq: chunks.length ? chunks[chunks.length - 1].seq + 1 : 0, queue: chunks.map((c) => ({ seq: c.seq, blob: c.blob, saved: null })),
      busy: false, stopping: true, finished: false, recovered: true };
    uploadCtxs.add(ctx);
    pump(ctx);
  }
  updateUploadState();
}

function pendingUploads() { let n = 0; for (const c of uploadCtxs) n += c.queue.length; return n; }

// Lossless capture: an AudioWorklet grabs the raw mic samples and packs them as
// 24-bit little-endian PCM, 2 seconds per chunk (288 KB). The server turns them into FLAC.
const PCM_WORKLET = `
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super(); this.size = sampleRate * 2 * 3; this.buf = new Uint8Array(this.size); this.n = 0; this.on = true;
    this.port.onmessage = (e) => { if (e.data === 'flush') { this.send(); this.port.postMessage({ done: true }); this.on = false; } };
  }
  send() { if (!this.n) return; const out = this.buf.slice(0, this.n).buffer; this.port.postMessage({ pcm: out }, [out]); this.n = 0; }
  process(inputs) {
    if (!this.on) return false;
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      const v = ch[i] > 1 ? 1 : ch[i] < -1 ? -1 : ch[i];
      const x = v < 0 ? Math.round(v * 8388608) : Math.round(v * 8388607);
      this.buf[this.n++] = x & 255; this.buf[this.n++] = (x >> 8) & 255; this.buf[this.n++] = (x >> 16) & 255;
      if (this.n >= this.size) this.send();
    }
    return true;
  }
}
registerProcessor('pcm-capture', PcmCapture);`;
let recAC = null, recACReady = null;
function prepareRecordingAudio() { // called from the Join click so the browser allows audio processing
  if (recAC || !window.AudioWorkletNode) return;
  try {
    recAC = new AudioContext({ sampleRate: 48000 });
    recACReady = recAC.audioWorklet.addModule(URL.createObjectURL(new Blob([PCM_WORKLET], { type: 'text/javascript' })));
  } catch { recAC = null; }
}
const wantLossless = () => ($('#quality').value || 'lossless') === 'lossless';

async function makePcmRecorder(mic, ctx) {
  await recACReady;
  if (recAC.state === 'suspended') await recAC.resume().catch(() => {});
  const src = recAC.createMediaStreamSource(new MediaStream([mic])); // mic here is the recording copy
  const node = new AudioWorkletNode(recAC, 'pcm-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
  const sink = recAC.createGain(); sink.gain.value = 0; // keeps the graph running without playing anything
  src.connect(node); node.connect(sink); sink.connect(recAC.destination);
  const r = { state: 'recording' };
  node.port.onmessage = (e) => {
    if (e.data.pcm) enqueueChunk(ctx, new Blob([e.data.pcm]));
    if (e.data.done) { try { src.disconnect(); node.disconnect(); sink.disconnect(); } catch {} mic.stop(); ctx.stopping = true; pump(ctx); }
  };
  r.stop = () => { if (r.state === 'inactive') return; r.state = 'inactive'; node.port.postMessage('flush'); };
  return r;
}

let recStarting = false;
async function startRecorder(sessionId, startedAt) {
  if (recStarting) return;
  if (recorder && recorder.state !== 'inactive' && recCtx && recCtx.session === sessionId) return; // already recording this session
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  const liveMic = localStream && localStream.getAudioTracks()[0];
  if (!liveMic) { toast('No microphone — nothing to record.'); return; }
  // Record from a copy of the mic so pausing can silence the recording without muting the live call.
  const mic = liveMic.clone();
  const ctx = { session: sessionId, track: rid(12), seq: 0, name: me.name, offset: 0, mime: '', queue: [], busy: false, stopping: false, finished: false, recTrack: mic };
  mic.enabled = me.mic && !recState.paused;
  recStarting = true;
  try {
    if (wantLossless() && recAC) {
      recorder = await makePcmRecorder(mic, ctx);
      ctx.mime = 'audio/pcm;rate=48000;bits=24;channels=1';
    } else {
      if (!window.MediaRecorder) throw new Error('this browser cannot record audio — use Chrome, Edge or Firefox');
      const mime = pickMime();
      const mr = new MediaRecorder(new MediaStream([mic]), { mimeType: mime || undefined, audioBitsPerSecond: 256000 });
      mr.ondataavailable = (e) => { if (e.data && e.data.size) enqueueChunk(ctx, e.data); };
      mr.onstop = () => { mic.stop(); ctx.stopping = true; pump(ctx); };
      mr.start(2000);
      recorder = mr;
      ctx.mime = mr.mimeType || mime || 'audio/webm';
    }
    ctx.offset = Math.max(0, Math.round(serverNow() - startedAt));
    recCtx = ctx; uploadCtxs.add(ctx);
    disk.saveTrack(ctx);
    if (!recState.active || recState.sessionId !== sessionId) recorder.stop(); // stopped while we were starting
  } catch (e) {
    toast('Recording failed to start: ' + (e.message || e));
  } finally { recStarting = false; }
  updateUploadState();
}

async function pump(ctx) {
  if (ctx.busy) return; ctx.busy = true;
  let delay = 1000;
  while (ctx.queue.length) {
    const item = ctx.queue[0];
    const q = new URLSearchParams({ session: ctx.session, track: ctx.track, seq: item.seq, name: ctx.name, mime: ctx.mime, offset: ctx.offset });
    try {
      const r = await fetch('/api/rec/chunk?' + q, { method: 'POST', headers: headers({ 'Content-Type': 'application/octet-stream' }), body: item.blob });
      await r.text().catch(() => {});
      // 400/404/409: the server can't take this chunk (e.g. the session was deleted) — drop it, don't retry forever
      if (!r.ok && ![400, 404, 409].includes(r.status)) throw new Error(r.status);
      ctx.queue.shift(); delay = 1000;
      if (item.saved) await item.saved;
      disk.dropChunk(ctx.track, item.seq);
    } catch {
      updateUploadState();
      await new Promise((res) => setTimeout(res, delay)); delay = Math.min(delay * 2, 15000);
    }
    updateUploadState();
  }
  if (ctx.stopping && !ctx.finished) {
    try {
      await fetch(`/api/rec/finish?session=${ctx.session}&track=${ctx.track}`, { method: 'POST', headers: headers() });
      ctx.finished = true; uploadCtxs.delete(ctx);
      disk.dropTrack(ctx.track);
      if (ctx.recovered) toast('Audio saved from your last session has been uploaded ✓', 6000);
    } catch { ctx.busy = false; setTimeout(() => pump(ctx), 3000); return; }
  }
  ctx.busy = false;
  updateUploadState();
}

function updateUploadState() {
  const el = $('#uploadState');
  const n = pendingUploads();
  const recording = recorder && recorder.state === 'recording';
  if (n > 15 && recCtx && recCtx.mime.includes('pcm') && recorder && recorder.state === 'recording') { el.className = 'upload-state warn'; el.textContent = `Your internet can't keep up with lossless (${n * 2}s behind) — it's buffered, keep this tab open. Next time pick “Compressed”.`; }
  else if (n > 2) { el.className = 'upload-state warn'; el.textContent = `Uploading audio… ${n * 2}s behind`; }
  else if (recording && recState.paused) { el.className = 'upload-state warn'; el.textContent = 'Paused — nothing is being recorded'; }
  else if (recording) { el.className = 'upload-state ok'; el.textContent = 'Your track is saving'; }
  else if (uploadCtxs.size) { el.className = 'upload-state warn'; el.textContent = 'Finishing upload…'; }
  else if (recCtx) { el.className = 'upload-state ok'; el.textContent = 'All audio saved ✓'; }
  else { el.textContent = ''; }
  // Also show it on the join screen, for someone who just left or was removed mid-recording
  const lob = $('#lobbyUpload');
  if (lob) {
    const recovering = [...uploadCtxs].some((c) => c.recovered);
    if (!joined && uploadCtxs.size) { lob.hidden = false; lob.className = 'upload-state warn'; lob.textContent = recovering ? `Uploading audio saved from your last session (${pendingUploads() * 2}s left) — keep this tab open…` : 'Finishing your audio upload — keep this tab open…'; }
    else if (!joined && recCtx) { lob.hidden = false; lob.className = 'upload-state ok'; lob.textContent = 'All your recorded audio is saved ✓'; }
    else lob.hidden = true;
  }
}

let recTimer = null;
function updateRecTrack() {
  // Silence (not stop) the recording while paused or muted, so every track keeps the same timeline
  if (recCtx && recCtx.recTrack) recCtx.recTrack.enabled = me.mic && !recState.paused;
}
function recordedMs() {
  const now = serverNow() - recState.startedAt;
  const paused = (recState.pauses || []).reduce((s, x) => s + Math.max(0, (x.end == null ? now : x.end) - x.start), 0);
  return Math.max(0, now - paused);
}

function applyRec(r, initial) {
  const was = recState.active;
  const wasPaused = !!recState.paused;
  recState = r || { active: false };
  const btn = $('#recBtn');
  btn.classList.toggle('on', !!recState.active);
  btn.textContent = recState.active ? '■ Stop recording' : '● Start recording';
  const pb = $('#pauseBtn');
  pb.hidden = !recState.active;
  pb.textContent = recState.paused ? '▶ Resume' : '❚❚ Pause';
  pb.classList.toggle('paused', !!recState.paused);
  $('#recBadge').hidden = !recState.active;
  $('#recBadge').classList.toggle('paused', !!recState.paused);
  $('#recLabel').textContent = recState.paused ? 'PAUSED' : '';
  updateRecTrack();
  updateUploadState();
  if (recState.active && !initial && was && wasPaused !== !!recState.paused) {
    const msg = recState.paused ? `⏸ Recording paused by ${recState.pausedBy} — nothing is being recorded` : `🔴 Recording resumed by ${recState.pausedBy}`;
    toast(msg); chatLine(null, msg);
  }
  clearInterval(recTimer);
  if (recState.active) {
    const tick = () => {
      const t = Math.floor(recordedMs() / 1000);
      $('#recTime').textContent = [t / 3600, (t % 3600) / 60, t % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':');
    };
    tick(); recTimer = setInterval(tick, 500);
    startRecorder(recState.sessionId, recState.startedAt);
    if (!was && !initial) { toast(`🔴 Recording started by ${recState.by}`); chatLine(null, `Recording started by ${recState.by}`); }
  } else {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    if (was && !initial) { toast(`Recording stopped by ${recState.stoppedBy || 'someone'} — tracks are in the Recordings tab`); chatLine(null, 'Recording stopped'); }
  }
  updateUploadState();
  refreshRecordings();
}

// ---------- live stream ----------
// Who's listening on the public page — hosts can invite any of them on air
let listenerInfo = { count: 0, list: [] };
function setListeners(info) {
  listenerInfo = typeof info === 'number' ? { count: info, list: [] } : (info || { count: 0, list: [] });
  const n = listenerInfo.count;
  const el = $('#listenerCount');
  el.textContent = `🎧 ${n} listening`;
  el.hidden = !(liveState.active || n > 0);
  const box = $('#listenerPanel');
  box.hidden = !n;
  $('#listenerHead').textContent = `🎧 Listening now (${n})`;
  $('#listenerList').innerHTML = listenerInfo.list.map((l) => `<div class="lrow"><span>${esc(l.name)}</span>${
    me.admin ? (l.invited ? '<span class="small muted">invited…</span>' : `<button class="btn tiny" data-invite="${esc(l.id)}" data-name="${esc(l.name)}">Invite on air</button>`) : ''}</div>`).join('');
}
async function inviteListener(id, name) {
  if (!confirm(`Invite ${name} on air?\n\nThey'll get a button to join the studio with their mic (and camera if they want). Their voice goes into the live stream and gets its own recorded track.`)) return;
  try { await post('/api/invite-listener', { listenerId: id }); } catch (e) { toast(e.message); }
}
document.addEventListener('click', (e) => { const b = e.target.closest('[data-invite]'); if (b) inviteListener(b.dataset.invite, b.dataset.name); });
let liveState = { active: false };
let invitedBy = '';
const liveUrl = () => location.origin + '/live/stream.m3u8';
function applyLive(s, initial) {
  const was = liveState.active;
  liveState = s || { active: false };
  const on = !!liveState.active;
  $('#liveBadge').hidden = !on;
  $('#listenerCount').hidden = !on;
  const b = $('#liveBtn');
  b.hidden = !me.admin;
  $('#adminLink').hidden = !me.admin;
  $('#soundLink').hidden = !me.admin;
  b.classList.toggle('on', on);
  b.textContent = on ? '■ End live' : '📡 Go live';
  $('#liveUrl').value = liveUrl();
  document.querySelector('.live-box').classList.toggle('on', on);
  $('#liveStatus').innerHTML = on
    ? `<b style="color:#ffb4b6">● Live now</b> — started by ${esc(liveState.by)}. Listeners hear the room about 20–30 seconds behind.`
    : 'Not live. A host can click <b>📡 Go live</b> to stream everyone\'s voices and shared MP3s.';
  if (!initial && on !== was) {
    const msg = on ? `📡 ${liveState.by} started the live stream — you're on air` : `Live stream ended by ${liveState.stoppedBy || 'a host'}`;
    toast(msg, 5000); chatLine(null, msg);
  }
}
$('#liveBtn').onclick = async () => {
  try {
    if (liveState.active) {
      if (!confirm('End the live stream? Recording keeps going.')) return;
      await post('/api/live/stop', {});
    } else {
      if (!confirm('Go live?\n\nEveryone\'s voices and any MP3s you play will be streamed publicly (YouTube is not included). This also starts recording if it isn\'t already.\n\nPlayback URL for RSS.com:\n' + liveUrl())) return;
      await post('/api/live/start', {});
    }
  } catch (e) { toast('Live: ' + e.message); }
};
$('#copyLive').onclick = async () => {
  try { await navigator.clipboard.writeText(liveUrl()); toast('Playback URL copied'); }
  catch { $('#liveUrl').select(); toast('Press Ctrl+C to copy'); }
};

$('#pauseBtn').onclick = async () => {
  if (!me.id || !recState.active) return;
  try { await post(recState.paused ? '/api/rec/resume' : '/api/rec/pause', {}); }
  catch (e) { toast('Recording: ' + e.message); }
};

$('#recBtn').onclick = async () => {
  if (!me.id) { toast('Still connecting to the room — wait a few seconds. If this keeps happening, the server is buffering the live connection (see README: Troubleshooting).', 7000); return; }
  try {
    if (recState.active) {
      if (!confirm('Stop recording for everyone?')) return;
      await post('/api/rec/stop', {});
    } else {
      await post('/api/rec/start', {});
    }
  } catch (e) { toast('Recording: ' + e.message); }
};

window.addEventListener('beforeunload', (e) => {
  if ((recorder && recorder.state === 'recording') || pendingUploads() > 0) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- recordings list ----------
let recRefreshTimer = null;
async function refreshRecordings() {
  clearTimeout(recRefreshTimer);
  recRefreshTimer = setTimeout(async () => {
    try {
      const r = await fetch('/api/recordings', { headers: headers() });
      if (!r.ok) return;
      const list = await r.json();
      renderRecordings($('#recList'), list);
      renderRecordings($('#recList2'), list);
    } catch {}
  }, 300);
}
function renderRecordings(el, list) {
  if (!el) return;
  if (!list.length) { el.innerHTML = '<p class="muted small">No recordings yet. Hit “Start recording” in the room.</p>'; return; }
  el.innerHTML = list.map((s) => {
    const started = s.startedAt ? new Date(s.startedAt) : null;
    const dur = s.stoppedAt && s.startedAt ? fmt((s.stoppedAt - s.startedAt - (s.pausedMs || 0)) / 1000) + (s.pauses ? ` · ${s.pauses} pause${s.pauses > 1 ? 's' : ''} cut` : '') : '';
    const tracks = s.tracks.length ? s.tracks.map((t) => {
      const base = `/rec/${s.id}/${encodeURIComponent(t.file)}`;
      const ext = t.file.split('.').pop();
      const links = ext === 'pcm' ? [] : [`<a href="${esc(withKey(base))}" download>Original .${esc(ext)}</a>`];
      if (cfg.ffmpeg) {
        const nr = nrParam(); const tag = nr.includes('clean=') ? ' (cleaned)' : '';
        links.push(`<a href="${esc(withKey(base + '?format=wav' + nr))}" download>WAV${tag}</a>`);
        links.push(`<a href="${esc(withKey(base + '?format=flac' + nr))}" download>FLAC${tag}</a>`);
      }
      const status = t.done ? '' : (s.active ? ' · recording…' : ' · incomplete');
      return `<div class="track"><div class="track-name">${esc(t.name)}</div>
        <div class="muted small">${/pcm|flac/.test(t.mime) ? 'Lossless 24-bit' : 'Compressed'} · ${(t.bytes / 1048576).toFixed(1)} MB · joined at +${fmt(t.offsetMs / 1000)}${status}</div>
        <div class="track-links">${links.join('')}</div></div>`;
    }).join('') : '<div class="muted small" style="margin-top:8px">No audio uploaded.</div>';
    let extra = '';
    if (s.shared && cfg.ffmpeg) {
      const base = `/rec/${s.id}/shared-audio`;
      extra += `<div class="track shared"><div class="track-name">🎵 Shared audio (MP3s)</div>
        <div class="muted small">${s.shared.titles.map(esc).join(', ')} — placed exactly where ${s.shared.count > 1 ? 'they' : 'it'} played · stereo${s.active ? ' · recording…' : ''}</div>
        <div class="track-links"><a href="${esc(withKey(base + '?format=wav' + (levelOn() ? '&level=1' : '')))}" download>WAV</a><a href="${esc(withKey(base + '?format=flac' + (levelOn() ? '&level=1' : '')))}" download>FLAC</a></div></div>`;
    }
    if (s.soundboard && cfg.ffmpeg) {
      const base = `/rec/${s.id}/soundboard`;
      extra += `<div class="track shared"><div class="track-name">🎛 Sound board</div>
        <div class="muted small">${s.soundboard} sound${s.soundboard > 1 ? 's' : ''} played — each placed exactly when its button was pressed · stereo${s.active ? ' · recording…' : ''}</div>
        <div class="track-links"><a href="${esc(withKey(base + '?format=wav' + (levelOn() ? '&level=1' : '')))}" download>WAV</a><a href="${esc(withKey(base + '?format=flac' + (levelOn() ? '&level=1' : '')))}" download>FLAC</a></div></div>`;
    }
    if (s.youtube && s.youtube.length) {
      extra += `<div class="track"><div class="track-name">▶ YouTube played <span class="muted small">(not recorded — add it in your editor)</span></div>
        ${s.youtube.map((y) => `<div class="muted small">at <b>${fmt(y.at / 1000)}</b> for ${fmt(y.length / 1000)} — <a href="https://youtu.be/${esc(y.src)}?t=${Math.floor(y.from)}" target="_blank" rel="noopener">${esc(y.title)}</a> from ${fmt(y.from)}</div>`).join('')}</div>`;
    }
    return `<div class="session"><div class="session-head">
        <b>${started ? esc(started.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })) : esc(s.id)}</b>
        ${s.active ? '<span class="live">● LIVE</span>' : `<span class="muted small">${dur}</span>`}
        <span class="spacer"></span>
        <a class="muted small" href="${esc(withKey(`/rec/${s.id}/manifest.json`))}" download title="Track names and start offsets">info</a>
        ${s.active ? '' : `<button class="btn tiny ghost" data-del-session="${esc(s.id)}">Delete</button>`}
      </div>${cfg.zip && s.tracks.length ? `
      <div class="all-row top"><span class="small">⬇ Download all${nrParam().includes('clean=') ? ' (cleaned)' : ''}${levelOn() ? ' (leveled)' : ''}:</span>
        <a class="btn tiny primary" data-zip href="${esc(withKey(`/rec/${s.id}/all.zip?format=wav${nrParam()}`))}" download>WAV zip</a>
        <a class="btn tiny" data-zip href="${esc(withKey(`/rec/${s.id}/all.zip?format=flac${nrParam()}`))}" download>FLAC zip</a>
        <span class="muted small">every track, lined up from 0:00</span></div>` : ''}${tracks}${extra}</div>`;
  }).join('');
}
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-zip]')) toast('Preparing your zip — for a long session this can take a few minutes before the download starts.', 7000);
});
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-del-session]'); if (!b) return;
  if (!confirm('Delete this whole recording session for everyone? This cannot be undone.')) return;
  const r = await fetch('/api/recordings/' + b.dataset.delSession, { method: 'DELETE', headers: headers() });
  if (!r.ok) toast('Could not delete: ' + ((await r.json().catch(() => ({}))).error || r.status));
  refreshRecordings();
});

// ---------- shared media (YouTube / MP3) ----------
let mediaState = { kind: null };
let yt = null, ytReady = false, ytApiPromise = null, ytSrc = null;
const audio = $('#mp3Audio');
let seeking = false;
let localVol = parseInt(store.get('ps.vol') || '70', 10);
$('#mVol').value = localVol;
audio.volume = localVol / 100;

function expectedPos() {
  const s = mediaState;
  return s.playing ? s.position + (serverNow() - s.updatedAt) / 1000 : (s.position || 0);
}
function loadYTApi() {
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => resolve();
    const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; s.onerror = reject;
    document.head.appendChild(s);
  });
  return ytApiPromise;
}

async function applyMedia(s) {
  const prev = mediaState;
  mediaState = s || { kind: null };
  $('#mediaStage').hidden = !mediaState.kind;
  document.querySelectorAll('#library li').forEach((li) => li.classList.toggle('playing', mediaState.kind === 'mp3' && li.dataset.file === mediaState.src));

  if (mediaState.kind !== 'mp3') { audio.pause(); if (audio.getAttribute('src')) { audio.removeAttribute('src'); audio.load(); } audio.dataset.src = ''; }
  if (mediaState.kind !== 'youtube' && yt && ytReady) { try { yt.stopVideo(); } catch {} ytSrc = null; }
  $('#ytWrap').hidden = mediaState.kind !== 'youtube';
  $('#mp3Wrap').hidden = mediaState.kind !== 'mp3';
  $('#unlockAudio').hidden = true;
  if (!mediaState.kind) return;

  if (mediaState.kind === 'mp3') {
    $('#mp3Title').textContent = mediaState.title || mediaState.src;
    if (audio.dataset.src !== mediaState.src) {
      audio.dataset.src = mediaState.src;
      audio.src = withKey('/media/' + encodeURIComponent(mediaState.src));
      audio.addEventListener('loadedmetadata', syncMedia, { once: true });
    }
  }
  if (mediaState.kind === 'youtube') {
    try { await loadYTApi(); } catch { toast('Could not load the YouTube player.'); return; }
    if (!yt) {
      ytSrc = mediaState.src;
      yt = new YT.Player('ytPlayer', {
        videoId: mediaState.src,
        playerVars: { autoplay: 1, controls: 0, disablekb: 1, modestbranding: 1, rel: 0, playsinline: 1, iv_load_policy: 3, start: Math.floor(expectedPos()) },
        events: {
          onReady: () => { ytReady = true; yt.setVolume(localVol); syncMedia(); },
          onStateChange: () => updateMediaUi(),
          onError: (e) => toast('YouTube error ' + e.data + ' — this video may not allow embedding.'),
        },
      });
    } else if (ytReady && ytSrc !== mediaState.src) {
      ytSrc = mediaState.src;
      yt.loadVideoById({ videoId: mediaState.src, startSeconds: expectedPos() });
      if (!mediaState.playing) setTimeout(() => yt.pauseVideo(), 600);
    }
  }
  syncMedia();
}

let ytStuckSince = 0;
function syncMedia() {
  const s = mediaState; if (!s.kind) return;
  const want = expectedPos();
  if (s.kind === 'mp3' && audio.readyState >= 1) {
    const dur = audio.duration || Infinity;
    if (want < dur && Math.abs(audio.currentTime - want) > 0.35) audio.currentTime = want; // tight, so what people hear matches the shared-audio track
    if (s.playing && audio.paused && want < dur - 0.3) {
      audio.play().then(() => { $('#unlockAudio').hidden = true; }).catch(() => { $('#unlockAudio').hidden = false; });
    }
    if (!s.playing && !audio.paused) audio.pause();
  }
  if (s.kind === 'youtube' && yt && ytReady && ytSrc === s.src) {
    const st = yt.getPlayerState(); const cur = yt.getCurrentTime() || 0; const dur = yt.getDuration() || 0;
    const ended = dur && want >= dur - 0.5;
    if (!ended && Math.abs(cur - want) > 1.2 && st !== 3) yt.seekTo(want, true);
    if (s.playing && !ended && st !== 1 && st !== 3) {
      yt.playVideo();
      if (!ytStuckSince) ytStuckSince = Date.now();
      else if (Date.now() - ytStuckSince > 4000) $('#unlockAudio').hidden = false;
    } else { ytStuckSince = 0; if (st === 1) $('#unlockAudio').hidden = true; }
    if (!s.playing && st === 1) yt.pauseVideo();
  }
  updateMediaUi();
}
setInterval(syncMedia, 1000);

function mediaDuration() {
  if (mediaState.kind === 'mp3') return isFinite(audio.duration) ? audio.duration : 0;
  if (mediaState.kind === 'youtube' && yt && ytReady) return yt.getDuration() || 0;
  return 0;
}
function updateMediaUi() {
  if (!mediaState.kind) return;
  const dur = mediaDuration();
  const pos = Math.min(expectedPos(), dur || Infinity);
  $('#mPlay').textContent = mediaState.playing ? '❚❚' : '▶';
  $('#mTime').textContent = fmt(pos);
  $('#mDur').textContent = fmt(dur);
  const seek = $('#mSeek');
  seek.max = dur || 100;
  if (!seeking) seek.value = pos;
  let title = mediaState.kind === 'youtube' ? mediaState.title : '';
  if (mediaState.kind === 'youtube' && !title && yt && ytReady && yt.getVideoData) title = yt.getVideoData().title || '';
  $('#mediaBy').textContent = [title, mediaState.playing ? 'Playing' : 'Paused', mediaState.by ? 'last action by ' + mediaState.by : ''].filter(Boolean).join(' · ');
}
setInterval(updateMediaUi, 250);

$('#mPlay').onclick = () => {
  const dur = mediaDuration();
  let pos = expectedPos();
  if (dur && pos >= dur - 0.5) pos = 0;
  post('/api/media', { action: mediaState.playing ? 'pause' : 'play', position: Math.min(pos, dur || pos) }).catch((e) => toast(e.message));
};
$('#mSeek').addEventListener('input', () => { seeking = true; $('#mTime').textContent = fmt($('#mSeek').value); });
$('#mSeek').addEventListener('change', () => { seeking = false; post('/api/media', { action: 'seek', position: parseFloat($('#mSeek').value) }).catch((e) => toast(e.message)); });
$('#mStop').onclick = () => post('/api/media', { action: 'stop' }).catch((e) => toast(e.message));
// ---------- sound board (buttons are pressed on /sound; everyone in the room hears them) ----------
const sfxCache = new Map(); // id -> preloaded <audio>
const sfxPlaying = new Set();
function loadSounds(list) {
  const keep = new Set();
  for (const s of list) {
    keep.add(s.id);
    const src = withKey('/sfx/' + s.file);
    const cur = sfxCache.get(s.id);
    if (!cur || cur.dataset.src !== src) { const a = new Audio(); a.preload = 'auto'; a.src = src; a.dataset.src = src; sfxCache.set(s.id, a); }
  }
  for (const id of [...sfxCache.keys()]) if (!keep.has(id)) sfxCache.delete(id);
}
function playSfx(d) {
  const src = withKey('/sfx/' + d.file);
  let a = sfxCache.get(d.id);
  if (!a || !a.paused) a = new Audio(src); // same button pressed again while it's still playing: overlap
  else a.currentTime = 0;
  a.volume = Math.max(0, Math.min(1, (d.volume ?? 1) * localVol / 100));
  sfxPlaying.add(a);
  a.onended = () => sfxPlaying.delete(a);
  a.play().catch(() => { $('#unlockAudio').hidden = false; });
}
function stopSfx() { for (const a of sfxPlaying) { a.pause(); a.currentTime = 0; } sfxPlaying.clear(); }

$('#mVol').addEventListener('input', () => {
  localVol = parseInt($('#mVol').value, 10); store.set('ps.vol', String(localVol));
  audio.volume = localVol / 100; if (yt && ytReady) yt.setVolume(localVol);
});
$('#unlockAudio').onclick = () => {
  ensureAudioCtx();
  if (mediaState.kind === 'mp3') audio.play().catch(() => {});
  if (mediaState.kind === 'youtube' && yt && ytReady) yt.playVideo();
  $('#unlockAudio').hidden = true;
};

function parseYouTube(input) {
  const s = input.trim();
  if (/^[\w-]{11}$/.test(s)) return { id: s, start: 0 };
  let u; try { u = new URL(s.startsWith('http') ? s : 'https://' + s); } catch { return null; }
  let id = null;
  if (/(^|\.)youtu\.be$/.test(u.hostname)) id = u.pathname.slice(1, 12);
  else if (u.searchParams.get('v')) id = u.searchParams.get('v');
  else { const m = u.pathname.match(/\/(embed|shorts|live|v)\/([\w-]{11})/); if (m) id = m[2]; }
  if (!id || !/^[\w-]{11}$/.test(id)) return null;
  const t = u.searchParams.get('t') || u.searchParams.get('start') || '';
  let start = 0;
  if (/^\d+$/.test(t)) start = +t;
  else { const m = t.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/); if (m) start = (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0); }
  return { id, start };
}
$('#ytForm').onsubmit = async (e) => {
  e.preventDefault();
  const v = parseYouTube($('#ytInput').value);
  if (!v) { toast('That doesn’t look like a YouTube link.'); return; }
  ensureAudioCtx();
  try { await post('/api/media', { action: 'youtube', videoId: v.id, start: v.start }); $('#ytInput').value = ''; }
  catch (err) { toast(err.message); }
};

// library
function renderLibrary(list) {
  const ul = $('#library');
  if (!list.length) { ul.innerHTML = '<li class="muted small" style="background:none;padding-left:0">No audio files yet.</li>'; return; }
  ul.innerHTML = list.map((f) => `<li data-file="${esc(f.file)}" class="${mediaState.kind === 'mp3' && mediaState.src === f.file ? 'playing' : ''}">
      <span class="t" title="${esc(f.title)}${f.uploadedBy ? ' — uploaded by ' + esc(f.uploadedBy) : ''}">${esc(f.title)}</span>
      <button class="btn tiny" data-play="${esc(f.file)}" data-title="${esc(f.title)}">▶ Play</button>
      <button class="btn tiny ghost" data-del="${esc(f.file)}" aria-label="Delete">✕</button></li>`).join('');
}
$('#library').addEventListener('click', async (e) => {
  const play = e.target.closest('[data-play]'); const del = e.target.closest('[data-del]');
  if (play) { ensureAudioCtx(); post('/api/media', { action: 'mp3', file: play.dataset.play, title: play.dataset.title }).catch((err) => toast(err.message)); }
  if (del && confirm('Delete this audio file from the server?')) {
    const r = await fetch('/api/library/' + encodeURIComponent(del.dataset.del), { method: 'DELETE', headers: headers() });
    if (!r.ok) toast((await r.json().catch(() => ({}))).error || 'Delete failed');
  }
});
$('#mp3File').addEventListener('change', async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  for (const f of files) await uploadFile(f);
});
function uploadFile(file) {
  return new Promise((resolve) => {
    const bar = $('#uploadProg'); bar.hidden = false; bar.firstElementChild.style.width = '0%';
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/upload?' + new URLSearchParams({ title: file.name, by: me.name }));
    if (roomKey) xhr.setRequestHeader('x-room-key', roomKey);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) bar.firstElementChild.style.width = (ev.loaded / ev.total * 100) + '%'; };
    xhr.onloadend = () => {
      bar.hidden = true;
      if (xhr.status !== 200) { let m = 'Upload failed'; try { m = JSON.parse(xhr.responseText).error || m; } catch {} toast(m + ': ' + file.name); }
      else toast('Uploaded ' + file.name);
      resolve();
    };
    xhr.send(file);
  });
}

// ---------- chat ----------
function chatLine(name, text, opts = {}) {
  const log = $('#chatLog');
  const d = document.createElement('div');
  if (name && opts.listener) {
    d.className = 'listener-msg';
    d.innerHTML = `<span class="who">🎧 ${esc(name)}</span>`;
    d.append(document.createTextNode(text));
    if (me.admin && opts.listenerId) {
      const inv = document.createElement('button');
      inv.className = 'btn tiny invite-listener'; inv.textContent = 'Invite on air';
      inv.onclick = () => inviteListener(opts.listenerId, name);
      d.append(inv);
    }
    if (me.admin && opts.msgId) {
      const btn = document.createElement('button');
      btn.className = 'btn tiny ghost block-listener'; btn.textContent = 'Block';
      btn.title = 'Block this listener from chat';
      btn.onclick = async () => {
        if (!confirm(`Block ${name} from listener chat?`)) return;
        try { await post('/api/block-listener', { msgId: opts.msgId }); btn.remove(); } catch (e) { toast(e.message); }
      };
      d.append(btn);
    }
  } else if (name) { d.innerHTML = `<span class="who">${esc(name)}</span>`; d.append(document.createTextNode(text)); }
  else { d.className = 'sys'; d.textContent = text; }
  log.appendChild(d); log.scrollTop = log.scrollHeight;
  if (name && document.querySelector('.tab.active').dataset.tab !== 'chat') $('#chatDot').hidden = false;
}
$('#chatForm').onsubmit = (e) => {
  e.preventDefault(); const v = $('#chatInput').value.trim(); if (!v) return;
  post('/api/chat', { text: v }).catch(() => {}); $('#chatInput').value = '';
};

// ---------- tabs ----------
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  document.querySelectorAll('.tab-body').forEach((b) => { b.hidden = b.dataset.body !== t.dataset.tab; });
  if (t.dataset.tab === 'chat') $('#chatDot').hidden = true;
  if (t.dataset.tab === 'recs') refreshRecordings();
}));

// ---------- lobby ----------
$('#joinBtn').onclick = join;
$('#nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
$('#keyInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
$('#camOnJoin').addEventListener('change', startPreview);
$('#headphones').addEventListener('change', () => { store.set('ps.hp', $('#headphones').checked ? '1' : '0'); startPreview(); });
$('#noiseSup').addEventListener('change', () => { store.set('ps.ns', $('#noiseSup').checked ? '1' : '0'); startPreview(); });
document.querySelectorAll('.nr-select').forEach((sel) => {
  sel.value = store.get('ps.nr') || 'off';
  sel.addEventListener('change', () => {
    store.set('ps.nr', sel.value);
    document.querySelectorAll('.nr-select').forEach((o) => { o.value = sel.value; });
    refreshRecordings();
  });
});
const levelOn = () => store.get('ps.level') !== '0'; // on unless turned off
const nrParam = () => { const v = store.get('ps.nr') || 'off'; return (v === 'off' ? '' : '&clean=' + v) + (levelOn() ? '&level=1' : ''); };
document.querySelectorAll('.lvl-check').forEach((c) => {
  c.checked = levelOn();
  c.addEventListener('change', () => {
    store.set('ps.level', c.checked ? '1' : '0');
    document.querySelectorAll('.lvl-check').forEach((o) => { o.checked = c.checked; });
    refreshRecordings();
  });
});
$('#lobbyRecBtn').onclick = async () => {
  if (cfg.needsKey) roomKey = $('#keyInput').value;
  const r = await fetch('/api/recordings', { headers: headers() });
  if (r.status === 401) { $('#lobbyMsg').textContent = cfg.needsKey ? 'Enter the room password to see recordings.' : 'Not allowed.'; return; }
  if (cfg.needsKey) store.set('ps.key', roomKey);
  renderRecordings($('#recList2'), await r.json());
  $('#lobby').hidden = true; $('#recsScreen').hidden = false;
};
$('#backBtn').onclick = () => { $('#recsScreen').hidden = true; $('#lobby').hidden = false; };

// The accent color is set by the installer; pick dark or light text for buttons so it stays readable
function applyAccent(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || '')) return;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const root = document.documentElement.style;
  root.setProperty('--accent', hex);
  root.setProperty('--accent-ink', lum > 0.18 ? '#111209' : '#ffffff');
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(',');
  root.setProperty('--accent-rgb', rgb);
}

(async function init() {
  try { cfg = { ...cfg, ...(await (await fetch('/api/config')).json()) }; } catch {}
  document.title = cfg.roomName;
  $('#lobbyLogo').alt = cfg.roomName + ' logo';
  applyAccent(cfg.accent);
  $('#roomTitle').textContent = cfg.roomName; $('#roomTitle2').textContent = cfg.roomName;
  $('#roomInfo').textContent = `Up to ${cfg.maxPeers} people · every voice recorded on its own track`;
  $('#keyRow').hidden = !cfg.needsKey;
  $('#keyInput').value = roomKey;
  $('#nameInput').value = store.get('ps.name') || '';
  // Invited on air from the listen page: the invite works as a one-time pass instead of the room password
  const q = new URLSearchParams(location.search);
  if (/^inv_[a-f0-9]{32}$/.test(q.get('invite') || '')) {
    invitedBy = q.get('by') || 'The hosts';
    roomKey = q.get('invite');
    $('#keyRow').hidden = true; $('#lobbyRecBtn').hidden = true;
    $('#nameInput').value = (q.get('name') || '').slice(0, 40);
    $('#inviteBanner').hidden = false;
    $('#inviteBanner').textContent = `🎙 ${invitedBy} invited you on the show! Check your mic and camera, then join. Headphones help stop echo.`;
    history.replaceState(null, '', '/'); // don't leave the pass in the address bar
  }
  $('#headphones').checked = store.get('ps.hp') === '1';
  $('#noiseSup').checked = store.get('ps.ns') !== '0';
  $('#quality').value = store.get('ps.quality') || 'lossless';
  if (!window.isSecureContext) { $('#lobbyMsg').textContent = 'This page must be opened over https:// for the camera and mic to work.'; return; }
  startPreview();
  recoverLeftovers();
})();
