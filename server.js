#!/usr/bin/env node
// Podcast Studio — small self-hosted video chat for up to 5 people.
// - WebRTC mesh video/audio (server only relays signaling, so it stays light)
// - Each person's mic is recorded in their own browser and uploaded in
//   2-second chunks, giving one clean audio track per person
// - Shared YouTube / MP3 playback kept in sync for everyone
// - Recordings listed and downloadable from the same URL
// No npm dependencies. Node 18+.

'use strict';
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

// ---------- config ----------
// Settings come from CONFIG_FILE (written by the installer) or plain environment variables.
// We parse the file ourselves so passwords with $, quotes or backslashes are read exactly as typed.
if (process.env.CONFIG_FILE) {
  try {
    for (const raw of fs.readFileSync(process.env.CONFIG_FILE, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('='); if (i < 1) continue;
      const key = line.slice(0, i).trim();
      let val = line.slice(i + 1);
      if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/\\(.)/g, '$1');
      else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) val = val.slice(1, -1);
      process.env[key] = val;
    }
  } catch (e) { console.error('Could not read settings file', process.env.CONFIG_FILE, e.message); }
}
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
// Changes made in the admin panel are saved here and win over the installer's settings file.
// (Re-running the installer with an option removes that option from here, so the newest change wins.)
const OVERRIDES_FILE = path.join(DATA_DIR, 'settings.json');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); Object.assign(process.env, JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf8'))); } catch {}
// These can be changed live from the admin panel, so they're `let`
let ROOM_NAME = process.env.ROOM_NAME || 'Podcast Studio';
let ROOM_PASSWORD = process.env.ROOM_PASSWORD || '';
// Anyone who signs in with ADMIN_PASSWORD (instead of the room password) is a host and can remove people.
// It also unlocks the admin panel at /admin. If it isn't set, everyone in the room can remove people.
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
let BAN_MINUTES = parseInt(process.env.BAN_MINUTES || '15', 10);
const bans = new Map(); // ip -> until (ms)
let MAX_PEERS = parseInt(process.env.MAX_PEERS || '5', 10);
let LIVE_DELAY_MS = parseInt(process.env.LIVE_DELAY_MS || '7000', 10);
const TURN_HOST = process.env.TURN_HOST || '';
const TURN_SECRET = process.env.TURN_SECRET || '';
let MAX_MP3_MB = parseInt(process.env.MAX_MP3_MB || '150', 10);

const PUBLIC_DIR = path.join(__dirname, 'public');
// Custom logo / icons live with the data, so app updates never overwrite them
const BRAND_DIR = path.join(DATA_DIR, 'branding');
const BRAND_FILES = new Set(['logo.png', 'logo.svg', 'favicon.png', 'apple-touch-icon.png']);
let ACCENT_COLOR = /^#[0-9a-f]{6}$/i.test(process.env.ACCENT_COLOR || '') ? process.env.ACCENT_COLOR : '#8a9a4b';
const STARTED_AT = Date.now();
const REC_DIR = path.join(DATA_DIR, 'recordings');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const SOUNDS_DIR = path.join(DATA_DIR, 'sounds'); // sound board files + sounds.json
fs.mkdirSync(SOUNDS_DIR, { recursive: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(REC_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const HAS_ZIP = (() => { try { return spawnSync('zip', ['-v'], { stdio: 'ignore' }).status === 0; } catch { return false; } })();
const HAS_FFMPEG = (() => {
  try { return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0; }
  catch { return false; }
})();
let activeConversions = 0;
const MAX_CONVERSIONS = 2;

// ---------- state ----------
const peers = new Map(); // id -> { id, name, res, joinedAt }
let media = { kind: null, src: null, title: '', playing: false, position: 0, updatedAt: Date.now(), by: '' };
const REC_STATE_FILE = path.join(DATA_DIR, 'rec-state.json');
let rec = { active: false, sessionId: null, startedAt: 0, by: '' };
try { rec = { ...rec, ...JSON.parse(fs.readFileSync(REC_STATE_FILE, 'utf8')) }; } catch {}
function saveRec() { fs.writeFile(REC_STATE_FILE, JSON.stringify(rec), () => {}); }
const trackWriters = new Map(); // `${session}/${track}` -> { next, pending: Map, chain: Promise }

// ---------- helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json', '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.webm': 'audio/webm',
  '.mp4': 'audio/mp4', '.flac': 'audio/flac',
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 64 * 1024);
  try { return JSON.parse(buf.toString('utf8') || '{}'); } catch { return {}; }
}

function keyOf(req, url) { return String(req.headers['x-room-key'] || url.searchParams.get('key') || ''); }
function same(a, b) { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function isAdmin(req, url) { return ADMIN_PASSWORD ? (same(keyOf(req, url), ADMIN_PASSWORD) || adminSession(req)) : true; }
function authorized(req, url) {
  if (!ROOM_PASSWORD || adminSession(req)) return true;
  const key = keyOf(req, url);
  const inv = inviteFor(key);
  return same(key, ROOM_PASSWORD) || (!!ADMIN_PASSWORD && same(key, ADMIN_PASSWORD)) || (!!inv && !inv.revoked);
}

// ---- admin panel sign-in: a random session token in an HttpOnly cookie, 12 hours ----
const adminSessions = new Map(); // token -> expires (ms)
function adminSession(req) {
  const m = /(?:^|;\s*)ps_admin=([a-f0-9]{48})/.exec(req.headers.cookie || '');
  if (!m) return false;
  const exp = adminSessions.get(m[1]);
  if (!exp || exp < Date.now()) { adminSessions.delete(m[1]); return false; }
  return true;
}
// ---- slow down password guessing: too many wrong tries from one address locks it out for a while ----
const failures = new Map(); // ip -> { n, first, lockedUntil }
function lockedOut(req) { const f = failures.get(clientIp(req)); return f && f.lockedUntil > Date.now() ? Math.ceil((f.lockedUntil - Date.now()) / 60000) : 0; }
function noteFailure(req, max, lockMin) {
  const ip = clientIp(req); const now = Date.now();
  let f = failures.get(ip);
  if (!f || now - f.first > 15 * 60000) f = { n: 0, first: now, lockedUntil: 0 };
  f.n++; if (f.n >= max) f.lockedUntil = now + lockMin * 60000;
  failures.set(ip, f);
}
setInterval(() => { const now = Date.now(); for (const [ip, f] of failures) if (now - f.first > 30 * 60000 && f.lockedUntil < now) failures.delete(ip); for (const [t, e] of adminSessions) if (e < now) adminSessions.delete(t); }, 10 * 60000);

function publicConfig() { return { roomName: ROOM_NAME, needsKey: !!ROOM_PASSWORD, maxPeers: MAX_PEERS, ffmpeg: HAS_FFMPEG, zip: HAS_FFMPEG && HAS_ZIP, accent: ACCENT_COLOR }; }
function clientIp(req) {
  // Behind Caddy on the same machine, the real address is in X-Forwarded-For
  const local = /^(::ffff:)?127\.|^::1$/.test(req.socket.remoteAddress || '');
  const fwd = local && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : '';
  return fwd || req.socket.remoteAddress || '';
}
function banLeft(req) {
  const until = bans.get(clientIp(req));
  if (!until) return 0;
  if (until < Date.now()) { bans.delete(clientIp(req)); return 0; }
  return Math.ceil((until - Date.now()) / 60000);
}

function safeName(s, max = 40) {
  return String(s || '').normalize('NFKD').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, max) || 'guest';
}

function send(peer, event, data) {
  try { peer.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* closed */ }
}
function broadcast(event, data, exceptId) {
  for (const p of peers.values()) if (p.id !== exceptId) send(p, event, data);
}

function iceServers(peerId) {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (TURN_HOST && TURN_SECRET) {
    const username = `${Math.floor(Date.now() / 1000) + 24 * 3600}:${peerId}`;
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    list.push({ urls: [`stun:${TURN_HOST}:3478`] });
    list.push({ urls: [`turn:${TURN_HOST}:3478?transport=udp`, `turn:${TURN_HOST}:3478?transport=tcp`], username, credential });
  }
  return list;
}

function sessionStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

const validSession = (s) => /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/.test(s || '');
const validTrack = (t) => /^[a-z0-9]{6,24}$/.test(t || '');

// manifest writes are serialized per session
const manifestLocks = new Map();
function withManifest(sessionId, fn) {
  const prev = manifestLocks.get(sessionId) || Promise.resolve();
  const next = prev.then(async () => {
    const file = path.join(REC_DIR, sessionId, 'manifest.json');
    let m;
    try { m = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { m = { sessionId, startedAt: 0, stoppedAt: 0, tracks: [] }; }
    const out = await fn(m);
    await fsp.writeFile(file + '.tmp', JSON.stringify(m, null, 2));
    await fsp.rename(file + '.tmp', file);
    return out;
  });
  manifestLocks.set(sessionId, next.catch(() => {}));
  return next;
}

// ---------- static & media files ----------
async function serveFile(req, res, filePath, { download = null, cache = 'no-cache' } = {}) {
  let st;
  try { st = await fsp.stat(filePath); if (!st.isFile()) throw new Error(); }
  catch { res.writeHead(404); return res.end('Not found'); }
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache };
  if (download) headers['Content-Disposition'] = `attachment; filename="${download.replace(/"/g, '')}"`;
  const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
  if (range) {
    let start = range[1] === '' ? st.size - parseInt(range[2], 10) : parseInt(range[1], 10);
    let end = range[1] !== '' && range[2] !== '' ? parseInt(range[2], 10) : st.size - 1;
    if (isNaN(start) || start < 0) start = 0;
    end = Math.min(end, st.size - 1);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).pipe(res);
}

// ---------- recordings ----------
async function listRecordings() {
  let dirs = [];
  try { dirs = (await fsp.readdir(REC_DIR)).filter(validSession); } catch {}
  dirs.sort().reverse();
  const out = [];
  for (const d of dirs) {
    let m;
    try { m = JSON.parse(await fsp.readFile(path.join(REC_DIR, d, 'manifest.json'), 'utf8')); } catch { continue; }
    const tracks = [];
    for (const t of m.tracks) {
      let bytes = 0;
      try { bytes = (await fsp.stat(path.join(REC_DIR, d, t.file))).size; } catch {}
      tracks.push({ ...t, bytes });
    }
    const pausedTotal = m.stoppedAt ? pausedMs(m.pauses, m.stoppedAt - m.startedAt) : 0;
    const segs = mediaSegments(m, (m.stoppedAt || Date.now()) - m.startedAt);
    const shared = segs.filter((s) => s.kind === 'mp3');
    const youtube = segs.filter((s) => s.kind === 'youtube').map((s) => ({ title: s.title || s.src, src: s.src, at: editedTime(m, s.start), length: s.end - s.start, from: s.pos }));
    out.push({ id: d, startedAt: m.startedAt, stoppedAt: m.stoppedAt, pausedMs: pausedTotal, pauses: (m.pauses || []).length, active: rec.active && rec.sessionId === d, tracks,
      shared: shared.length ? { count: new Set(shared.map((s) => s.src)).size, titles: [...new Set(shared.map((s) => s.title || s.src))] } : null, youtube,
      soundboard: (m.sfx || []).filter((e) => e.kind === 'play').length });
  }
  return out;
}

async function handleChunk(req, res, url) {
  const session = url.searchParams.get('session');
  const track = url.searchParams.get('track');
  const seq = parseInt(url.searchParams.get('seq') || '-1', 10);
  if (!validSession(session) || !validTrack(track) || !(seq >= 0)) return json(res, 400, { error: 'bad params' });
  const dir = path.join(REC_DIR, session);
  if (!fs.existsSync(dir)) return json(res, 404, { error: 'no such session' });
  let body;
  try { body = await readBody(req, 16 * 1024 * 1024); } catch (e) { return json(res, e.code || 400, { error: 'body' }); }

  const key = `${session}/${track}`;
  let w = trackWriters.get(key);
  if (!w) {
    if (seq !== 0) {
      // Server restarted mid-recording, or we lost state: recover from manifest.
      const m = await withManifest(session, (m) => m.tracks.find((t) => t.track === track));
      if (!m) return json(res, 409, { error: 'unknown track' });
      w = { next: m.chunks || 0, pending: new Map(), chain: Promise.resolve(), file: path.join(dir, m.file), session, track, offsetMs: m.offsetMs || 0, mime: m.mime || '' };
    } else {
      const name = safeName(url.searchParams.get('name'));
      const mime = String(url.searchParams.get('mime') || 'audio/webm').slice(0, 60);
      const ext = mime.includes('pcm') ? 'pcm' : mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
      const offsetMs = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0);
      const file = `${name}-${track.slice(0, 6)}.${ext}`;
      await withManifest(session, (m) => {
        if (!m.tracks.find((t) => t.track === track)) {
          m.tracks.push({ track, name: String(url.searchParams.get('name') || 'guest').slice(0, 40), file, mime, offsetMs, chunks: 0, done: false, createdAt: Date.now() });
        }
      });
      w = { next: 0, pending: new Map(), chain: Promise.resolve(), file: path.join(dir, file), session, track, offsetMs, mime };
    }
    trackWriters.set(key, w);
  }

  if (seq < w.next || w.pending.has(seq)) return json(res, 200, { ok: true, dup: true });
  w.pending.set(seq, body);
  w.chain = w.chain.then(async () => {
    while (w.pending.has(w.next)) {
      const buf = w.pending.get(w.next); w.pending.delete(w.next);
      await fsp.appendFile(w.file, buf);
      live.feed(w, w.next, buf); // in order, so the live mixer can decode it
      w.next++;
    }
    const n = w.next;
    await withManifest(session, (m) => { const t = m.tracks.find((x) => x.track === track); if (t) t.chunks = n; });
  }).catch((e) => console.error('chunk write failed', e));
  await w.chain;
  json(res, 200, { ok: true });
}

// Raw lossless uploads are headerless 48 kHz / 24-bit / mono PCM
const inputArgs = (src) => src.endsWith('.pcm') ? ['-f', 's24le', '-ar', '48000', '-ac', '1', '-i', src] : ['-i', src];

// After a lossless track finishes, squeeze the raw PCM into FLAC (same audio, about half the disk space)
const compressing = new Set();
function compressTrack(session, track) {
  const key = `${session}/${track}`;
  if (!HAS_FFMPEG || compressing.has(key)) return;
  compressing.add(key);
  withManifest(session, (m) => m.tracks.find((x) => x.track === track)).then((t) => {
    if (!t || !t.file.endsWith('.pcm')) { compressing.delete(key); return; }
    const src = path.join(REC_DIR, session, t.file);
    const flacName = t.file.replace(/\.pcm$/, '.flac');
    const dst = path.join(REC_DIR, session, flacName);
    const ff = spawn('nice', ['-n', '15', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', ...inputArgs(src),
      '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', '-compression_level', '5', dst], { stdio: 'ignore' });
    ff.on('close', async (code) => {
      compressing.delete(key);
      if (code !== 0) { console.error(`[rec] FLAC compress failed for ${key}`); fs.rm(dst, () => {}); return; }
      await withManifest(session, (m) => { const x = m.tracks.find((y) => y.track === track); if (x) { x.file = flacName; x.mime = 'audio/flac'; } });
      fs.rm(src, () => {});
      console.log(`[rec] compressed ${key} -> ${flacName}`);
      broadcast('recordings', {});
    });
  });
}
// On startup, finish compressing anything left over from before a restart
setTimeout(async () => {
  let dirs = []; try { dirs = (await fsp.readdir(REC_DIR)).filter(validSession); } catch {}
  for (const d of dirs) {
    try {
      const m = JSON.parse(await fsp.readFile(path.join(REC_DIR, d, 'manifest.json'), 'utf8'));
      for (const t of m.tracks) if (t.file.endsWith('.pcm') && (t.done || m.stoppedAt)) compressTrack(d, t.track);
    } catch {}
  }
}, 3000);

function closePauses(pauses, endAt) {
  return (pauses || []).map((x) => ({ start: x.start, end: x.end == null ? endAt : x.end }));
}
function pausedMs(pauses, endAt) { return closePauses(pauses, endAt).reduce((s, x) => s + Math.max(0, x.end - x.start), 0); }

// Noise reduction for downloads, tuned for steady noise (fans, AC, computer hum).
// highpass removes low rumble; afftdn learns the noise floor and keeps tracking it.
// The denoiser works far better when told the actual noise level, so we measure each track first.
function cleanFilter(level, nf) {
  // Offsets chosen by measurement: light leaves speech essentially untouched;
  // strong removes roughly twice as much noise with a slight effect on the voice.
  if (level === 'light') return `highpass=f=80,afftdn=nr=14:nf=${Math.min(-20, nf + 6)}:tn=1`;
  if (level === 'strong') return `highpass=f=90,afftdn=nr=24:nf=${Math.min(-20, nf + 11)}:tn=1`;
  return '';
}
// Noise floor = how loud the quietest moments are (fan/room noise with nobody talking).
// Take half-second loudness readings across the track and use the 10th percentile.
function measureNoiseFloor(src) {
  return new Promise((resolve) => {
    const ff = spawn('nice', ['-n', '5', 'ffmpeg', '-hide_banner', '-nostats', ...inputArgs(src), '-vn', '-ac', '1', '-ar', '48000',
      '-af', 'asetnsamples=n=24000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-'],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    ff.stdout.on('data', (d) => { out += d; if (out.length > 4e6) out = out.slice(-2e6); });
    ff.on('close', () => {
      const vals = [...out.matchAll(/RMS_level=(-?[\d.]+)/g)].map((x) => parseFloat(x[1])).filter((v) => isFinite(v) && v > -90).sort((a, b) => a - b);
      if (!vals.length) return resolve(-50);
      const floor = vals[Math.floor(vals.length * 0.1)];
      resolve(Math.round(Math.max(-70, Math.min(-25, floor))));
    });
  });
}

// ---------- volume leveling ----------
// Voices: a slow "rider" (dynaudnorm) evens out leaning in/out over a few seconds without squashing,
// then a two-pass EBU R128 normalization sets the track to podcast loudness. -19 LUFS per mono voice
// gives a finished stereo mix around the -16 LUFS podcast standard. Music and sound board sit a bit lower.
const LEVEL = { voice: -19, music: -21, sfx: -21, tp: -1.5, lra: 11 };
// The rider works on a track already brought near the target: it aims each ~6 s stretch at a speech
// RMS of about -19 dBFS, boosts at most 4x (+12 dB), and leaves near-silence alone (t) so room noise
// between sentences isn't pumped up.
const voiceRider = (preDb) => `volume=${preDb.toFixed(1)}dB,dynaudnorm=f=400:g=15:p=0.95:m=4:r=0.11:t=0.02`;
function measureLoudness(inputArgsList, chain, target, abort) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-nostats', ...inputArgsList,
      ...(chain.includes('[') ? ['-filter_complex', `${chain},loudnorm=I=${target}:TP=${LEVEL.tp}:LRA=${LEVEL.lra}:print_format=json[o]`, '-map', '[o]'] : ['-af', `${chain ? chain + ',' : ''}loudnorm=I=${target}:TP=${LEVEL.tp}:LRA=${LEVEL.lra}:print_format=json`]),
      '-f', 'null', '-'];
    const ff = spawn('nice', ['-n', '5', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (abort) abort.onAbort = () => { if (ff.exitCode === null) ff.kill('SIGKILL'); };
    let err = ''; ff.stderr.on('data', (d) => { err += d; if (err.length > 2e5) err = err.slice(-1e5); });
    ff.on('close', () => {
      const m = err.match(/\{[^{}]*"input_i"[^{}]*\}/);
      try { const j = JSON.parse(m[0]); const i = parseFloat(j.input_i); resolve(isFinite(i) && i > -70 ? j : null); } catch { resolve(null); }
    });
  });
}
// The second pass: apply exactly the gain needed (linear, so dynamics are kept), then back to 48 kHz
function loudnormApply(j, target) {
  return `loudnorm=I=${target}:TP=${LEVEL.tp}:LRA=${LEVEL.lra}:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true,aresample=48000`;
}

// Builds one aligned (and optionally noise-reduced) WAV/FLAC of a voice track into the cache.
// Resolves to { out, outName }. `abort` lets the caller cancel (e.g. the browser gave up).
async function buildTrack(session, m, t, format, clean, abort, level) {
  const src = path.join(REC_DIR, session, t.file);
  const base = t.file.replace(/\.[^.]+$/, '');
  const ext = format === 'flac' ? 'flac' : 'wav';
  const lossless = /\.(pcm|flac)$/.test(t.file);
  if (clean !== 'light' && clean !== 'strong') clean = '';
  const outName = `${session}_${base}${clean ? '_' + clean + '-nr' : ''}${level ? '_leveled' : ''}.${ext}`;
  const out = path.join(CACHE_DIR, outName);
  // Reuse a finished conversion if the source hasn't changed since
  try { const o = await fsp.stat(out), si = await fsp.stat(src); if (o.mtimeMs >= si.mtimeMs && t.done) return { out, outName }; } catch {}
  const args = ['-hide_banner', '-loglevel', 'error', ...inputArgs(src), '-vn', '-ac', '1', '-ar', '48000'];
  // Line the track up with the session start, then cut out paused stretches.
  // Every track is cut at the same session times, so they stay in sync.
  const filters = [];
  if (clean) { const nf = await measureNoiseFloor(src); filters.push(cleanFilter(clean, nf)); console.log(`[nr] ${t.file}: noise floor ${nf} dB, ${clean}`); }
  if (level) { // before the padding/cuts, so only the person's own audio is measured
    const inArgs = [...inputArgs(src), '-vn', '-ac', '1', '-ar', '48000'];
    const j0 = await measureLoudness(inArgs, filters.join(','), LEVEL.voice, abort);
    if (j0) {
      filters.push(voiceRider(Math.max(-30, Math.min(30, LEVEL.voice - parseFloat(j0.input_i)))));
      const j = await measureLoudness(inArgs, filters.join(','), LEVEL.voice, abort);
      if (j) filters.push(loudnormApply(j, LEVEL.voice));
      console.log(`[level] ${t.file}: ${j0.input_i} LUFS -> ${LEVEL.voice}`);
    }
  }
  if (t.offsetMs > 0) filters.push(`adelay=${t.offsetMs}|${t.offsetMs}`);
  const cut = pauseCutFilter(m);
  if (cut) filters.push(cut);
  if (filters.length) args.push('-af', filters.join(','));
  if (ext === 'flac') args.push('-c:a', 'flac', ...(lossless ? ['-sample_fmt', 's32', '-bits_per_raw_sample', '24'] : []));
  else args.push('-c:a', lossless ? 'pcm_s24le' : 'pcm_s16le');
  const tmp = out + '.' + crypto.randomBytes(3).toString('hex') + '.part';
  args.push('-y', '-f', ext, tmp);
  await runFfmpeg(args, tmp, out, abort);
  return { out, outName };
}
// Run ffmpeg writing to tmp, then move it into place. Rejects with ffmpeg's error text.
function runFfmpeg(args, tmp, out, abort) {
  return new Promise((resolve, reject) => {
    const ff = spawn('nice', ['-n', '5', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; ff.stderr.on('data', (d) => { err += d; });
    if (abort) abort.onAbort = () => { if (ff.exitCode === null) ff.kill('SIGKILL'); };
    ff.on('close', async (code) => {
      if (code !== 0) { fs.rm(tmp, () => {}); return reject(new Error(err.slice(0, 300) || 'conversion stopped')); }
      await fsp.rename(tmp, out).catch(() => {});
      resolve();
    });
  });
}
function abortOnClose(res) { const a = { onAbort: null }; res.on('close', () => { if (!res.writableEnded && a.onAbort) a.onAbort(); }); return a; }

async function convert(req, res, session, m, t, format, clean, level) {
  if (!HAS_FFMPEG) { res.writeHead(501); return res.end('ffmpeg is not installed on the server'); }
  if (activeConversions >= MAX_CONVERSIONS) { res.writeHead(503, { 'Retry-After': '10' }); return res.end('Server is busy converting other tracks; try again in a moment.'); }
  activeConversions++;
  try {
    const { out, outName } = await buildTrack(session, m, t, format, clean, abortOnClose(res), level);
    if (!res.destroyed) serveFile(req, res, out, { download: outName });
  } catch (e) { if (!res.writableEnded && !res.destroyed) { res.writeHead(500); res.end('Conversion failed: ' + e.message); } }
  finally { activeConversions--; }
}

// Converted downloads are kept for a few hours so repeat downloads are instant, then cleaned up
setInterval(async () => {
  let files = []; try { files = await fsp.readdir(CACHE_DIR); } catch {}
  for (const f of files) {
    try { const st = await fsp.stat(path.join(CACHE_DIR, f)); if (Date.now() - st.mtimeMs > 6 * 3600e3) await fsp.rm(path.join(CACHE_DIR, f), { force: true }); } catch {}
  }
}, 30 * 60e3);

// ---------- shared audio track ----------
// While recording, every play/pause/seek/change of shared media is logged with its session time.
// From that log the server rebuilds a "Shared audio" track: each MP3 placed exactly where it played.
function logMedia() {
  if (!rec.active) return;
  const sid = rec.sessionId;
  const ev = { at: Date.now() - rec.startedAt, kind: media.kind, src: media.src, title: media.title, playing: !!media.playing, position: currentPosition() };
  if (media.kind === 'mp3') {
    // keep a copy with the session, so deleting it from the library later doesn't break the track
    const copy = path.join(REC_DIR, sid, 'media-' + media.src);
    if (!fs.existsSync(copy)) fs.copyFile(path.join(MEDIA_DIR, media.src), copy, () => {});
  }
  withManifest(sid, (m) => { (m.media = m.media || []).push(ev); }).catch(() => {});
}

// Turn the log into playing stretches: [{ kind, src, title, start, end, pos }]
function mediaSegments(m, totalMs) {
  const ev = m.media || [];
  const out = [];
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i];
    if (!e.kind || !e.playing) continue;
    const end = Math.min(i + 1 < ev.length ? ev[i + 1].at : totalMs, totalMs);
    if (end - e.at < 20) continue;
    out.push({ kind: e.kind, src: e.src, title: e.title, start: e.at, end, pos: e.position || 0 });
  }
  return out;
}

// ffmpeg filter that removes paused stretches (same for every track, so they stay in sync)
function pauseCutFilter(m) {
  const cuts = closePauses(m.pauses, m.stoppedAt ? m.stoppedAt - m.startedAt : 1e12).filter((x) => x.end > x.start);
  if (!cuts.length) return '';
  return `aselect='not(${cuts.map((x) => `between(t,${(x.start / 1000).toFixed(3)},${(x.end / 1000).toFixed(3)})`).join('+')})',asetpts=N/SR/TB`;
}
// Where a session time lands in the final edit, once pauses are cut out
function editedTime(m, at) {
  return at - closePauses(m.pauses, m.stoppedAt ? m.stoppedAt - m.startedAt : 1e12).reduce((s, x) => s + Math.max(0, Math.min(at, x.end) - x.start), 0);
}

// Sound board presses in the recording: [{ start, end, file, volume }]
function sfxSegments(m, totalMs, dir) {
  const ev = m.sfx || []; const out = [];
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i]; if (e.kind !== 'play') continue;
    const stop = ev.slice(i + 1).find((x) => x.kind === 'stop');
    const end = Math.min(stop ? stop.at : totalMs, totalMs);
    if (end - e.at < 20) continue;
    const own = path.join(dir, 'sfx-' + e.file);
    const file = fs.existsSync(own) ? own : path.join(SOUNDS_DIR, e.file);
    if (fs.existsSync(file)) out.push({ start: e.at, end, pos: 0, file, volume: e.volume ?? 1 });
  }
  return out;
}

// Builds the shared-music or sound board track (stereo, aligned, pauses cut) into the cache.
async function buildShared(session, m, format, which, abort, level) {
  const ext = format === 'flac' ? 'flac' : 'wav';
  const outName = `${session}_${which}${level ? '_leveled' : ''}.${ext}`;
  const out = path.join(CACHE_DIR, outName);
  if (m.stoppedAt && fs.existsSync(out)) return { out, outName };
  const totalMs = (m.stoppedAt || Date.now()) - m.startedAt;
  const dir = path.join(REC_DIR, session);
  const segs = which === 'soundboard' ? sfxSegments(m, totalMs, dir) : mediaSegments(m, totalMs).filter((s) => s.kind === 'mp3').map((s) => {
    const own = path.join(dir, 'media-' + s.src);
    return { ...s, file: fs.existsSync(own) ? own : path.join(MEDIA_DIR, s.src), volume: 1 };
  }).filter((s) => fs.existsSync(s.file));
  const total = (totalMs / 1000).toFixed(3);
  const args = ['-hide_banner', '-loglevel', 'error'];
  const parts = [];
  if (!segs.length) {
    args.push('-f', 'lavfi', '-t', total, '-i', 'anullsrc=r=48000:cl=stereo');
    parts.push('[0:a]anull[m]');
  } else {
    segs.forEach((s, i) => {
      args.push('-ss', s.pos.toFixed(3), '-t', ((s.end - s.start) / 1000).toFixed(3), '-i', s.file);
      parts.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${(s.volume ?? 1).toFixed(2)},adelay=${Math.round(s.start)}|${Math.round(s.start)}[s${i}]`);
    });
    parts.push(segs.length > 1 ? `${segs.map((_, i) => `[s${i}]`).join('')}amix=inputs=${segs.length}:normalize=0:duration=longest[m]` : '[s0]anull[m]');
  }
  const cut = pauseCutFilter(m);
  let gain = '';
  if (level && segs.length) { // one fixed gain for the whole track, so relative volumes inside it stay as they were
    const target = which === 'soundboard' ? LEVEL.sfx : LEVEL.music;
    const j = await measureLoudness(args.slice(3), parts.join(';') + ';[m]anull', target, abort);
    if (j) { gain = ',' + loudnormApply(j, target); console.log(`[level] ${which}: ${j.input_i} LUFS -> ${target}`); }
  }
  parts.push(`[m]apad=whole_dur=${total},atrim=end=${total}${gain}${cut ? ',' + cut : ''}[out]`);
  const tmp = out + '.' + crypto.randomBytes(3).toString('hex') + '.part';
  args.push('-filter_complex', parts.join(';'), '-map', '[out]', '-ac', '2', '-ar', '48000',
    ...(ext === 'flac' ? ['-c:a', 'flac'] : ['-c:a', 'pcm_s16le']), '-y', '-f', ext, tmp);
  await runFfmpeg(args, tmp, out, abort);
  return { out, outName };
}

// "Download all": every voice track + shared music + sound board, aligned, in one zip.
// Tracks are converted one after another (reusing anything already converted), then
// streamed out with the system `zip` tool (stored, not recompressed; handles files over 4 GB).
async function downloadAll(req, res, session, m, format, clean, level) {
  if (!HAS_FFMPEG || !HAS_ZIP) { res.writeHead(501); return res.end('Download all needs ffmpeg and zip on the server. Re-run the installer to add them.'); }
  if (activeConversions >= MAX_CONVERSIONS) { res.writeHead(503, { 'Retry-After': '15' }); return res.end('Server is busy converting other tracks; try again in a moment.'); }
  activeConversions++;
  const ext = format === 'flac' ? 'flac' : 'wav';
  if (clean !== 'light' && clean !== 'strong') clean = '';
  const abort = abortOnClose(res);
  let gone = false; res.on('close', () => { gone = true; });
  const work = path.join(CACHE_DIR, 'zip-' + crypto.randomBytes(4).toString('hex'));
  try {
    const files = []; const lines = [];
    const totalMs = (m.stoppedAt || Date.now()) - m.startedAt;
    for (const t of m.tracks) {
      if (gone) return;
      const r = await buildTrack(session, m, t, ext, clean, abort, level);
      files.push(r.out); lines.push(`${r.outName}  —  ${t.name}${t.offsetMs > 1000 ? ` (joined ${Math.round(t.offsetMs / 1000)} s in; the start is silence)` : ''}`);
    }
    if (mediaSegments(m, totalMs).some((s) => s.kind === 'mp3')) { const r = await buildShared(session, m, ext, 'shared-audio', abort, level); files.push(r.out); lines.push(`${r.outName}  —  shared music (every MP3 played, stereo)`); }
    if ((m.sfx || []).some((e) => e.kind === 'play')) { const r = await buildShared(session, m, ext, 'soundboard', abort, level); files.push(r.out); lines.push(`${r.outName}  —  sound board (every button press, stereo)`); }
    if (gone) return;
    fs.mkdirSync(work);
    const when = m.startedAt ? new Date(m.startedAt).toString() : session;
    const yt = mediaSegments(m, totalMs).filter((s) => s.kind === 'youtube');
    fs.writeFileSync(path.join(work, 'How to use these tracks.txt'), [
      `${ROOM_NAME} — recording from ${when}`, '',
      'Import every file below into your editor and put each one on its own track at 0:00.',
      'They are already lined up with each other, and any paused parts have been cut out.',
      clean ? `Noise reduction (${clean}) was applied to the voice tracks.` : 'No noise reduction was applied.',
      level ? 'Volume leveling was applied: every voice is evened out and set to the same loudness (about -16 LUFS once mixed, the podcast standard), with music and sound effects a little lower.' : 'No volume leveling was applied (tracks are at their recorded levels).', '',
      ...lines,
      ...(yt.length ? ['', 'YouTube played during the show (not included — add it in your editor):', ...yt.map((s) => `  at ${Math.floor(editedTime(m, s.start) / 60000)}:${String(Math.floor(editedTime(m, s.start) / 1000) % 60).padStart(2, '0')} — ${s.title || s.src} (https://youtu.be/${s.src}?t=${Math.floor(s.pos)})`)] : []),
      '', 'info.json has the technical details (track names, start offsets, pauses).', '',
    ].join('\r\n'));
    fs.copyFileSync(path.join(REC_DIR, session, 'manifest.json'), path.join(work, 'info.json'));
    files.push(path.join(work, 'How to use these tracks.txt'), path.join(work, 'info.json'));
    const name = `${session}_all-tracks${clean ? '_' + clean + '-nr' : ''}${level ? '_leveled' : ''}_${ext}.zip`;
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
    const z = spawn('zip', ['-0', '-j', '-q', '-', ...files], { stdio: ['ignore', 'pipe', 'ignore'] });
    abort.onAbort = () => { if (z.exitCode === null) z.kill('SIGKILL'); };
    z.stdout.pipe(res);
    await new Promise((r) => z.on('close', r));
    console.log(`[zip] ${name} (${files.length} files)`);
  } catch (e) {
    if (!res.headersSent && !res.destroyed) { res.writeHead(500); res.end('Could not build the zip: ' + e.message); }
    else res.destroy();
  } finally {
    activeConversions--;
    fs.rm(work, { recursive: true, force: true }, () => {});
  }
}

async function renderShared(req, res, session, m, format, which = 'shared-audio', level = false) {
  if (!HAS_FFMPEG) { res.writeHead(501); return res.end('ffmpeg is not installed on the server'); }
  if (activeConversions >= MAX_CONVERSIONS) { res.writeHead(503, { 'Retry-After': '10' }); return res.end('Server is busy converting other tracks; try again in a moment.'); }
  activeConversions++;
  try {
    const { out, outName } = await buildShared(session, m, format, which, abortOnClose(res), level);
    if (!res.destroyed) serveFile(req, res, out, { download: outName });
  } catch (e) { if (!res.writableEnded && !res.destroyed) { res.writeHead(500); res.end(`Could not build the ${which === 'soundboard' ? 'sound board' : 'shared audio'} track: ` + e.message); } }
  finally { activeConversions--; }
}

// ---------- live stream ----------
// Builds one mixed stream (every voice + shared MP3s) from the audio already being uploaded for
// the recording, and publishes it as HLS at /live/stream.m3u8 — the "Playback URL" RSS.com asks for.
// Each uploaded chunk is placed by its exact position in the session (same as the aligned
// downloads), and the mix runs a few seconds behind real time so slower uploads still make it in.
const LIVE_DIR = path.join(DATA_DIR, 'live');
const live = (() => {
  const SR = 48000;
  const TICK_MS = 100;
  const state = { active: false, startedAt: 0, by: '' };
  const tracks = new Map();   // key -> { blocks: [{start, data(Float32 mono)}], next, dec }
  let music = null;           // { blocks: [{start, data(Float32 stereo interleaved)}], next, dec }
  const sfx = [];             // sound board presses currently sounding: same shape as music, plus vol
  let enc = null, timer = null, outPos = 0;

  const sessionSample = (ms) => Math.round(ms * SR / 1000);
  const nowSample = () => sessionSample(Date.now() - rec.startedAt);

  // Only keep audio while live; otherwise just keep count (so positions stay right) and throw it away
  function pushBlock(src, data, frames) { if (state.active) src.blocks.push({ start: src.next, data, frames }); src.next += frames; }

  // --- voices: called for every chunk written to a track, in order ---
  function feed(w, seq, buf) {
    if (!rec.active || w.session !== rec.sessionId) return;
    const key = `${w.session}/${w.track}`;
    let t = tracks.get(key);
    if (!t) {
      t = { blocks: [], next: sessionSample(w.offsetMs) + (w.mime.includes('pcm') ? seq * SR * 2 : 0), dec: null, rest: Buffer.alloc(0) };
      if (!w.mime.includes('pcm')) {
        if (seq !== 0) return; // compressed audio can only be decoded from its first chunk
        t.dec = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 'f32le', '-ac', '1', '-ar', String(SR), 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
        t.dec.stdin.on('error', () => {});
        t.dec.stdout.on('data', (d) => { const all = Buffer.concat([t.rest, d]); const n = Math.floor(all.length / 4); t.rest = all.subarray(n * 4); const f = new Float32Array(n); for (let i = 0; i < n; i++) f[i] = all.readFloatLE(i * 4); pushBlock(t, f, n); });
      }
      tracks.set(key, t);
    }
    if (t.dec) { try { t.dec.stdin.write(buf); } catch {} return; }
    // raw 24-bit PCM: convert directly
    const n = Math.floor(buf.length / 3); const f = new Float32Array(n);
    for (let i = 0; i < n; i++) { let v = buf[i * 3] | (buf[i * 3 + 1] << 8) | (buf[i * 3 + 2] << 16); if (v & 0x800000) v -= 0x1000000; f[i] = v / 8388608; }
    pushBlock(t, f, n);
  }
  function endTrack(key) { const t = tracks.get(key); if (t && t.dec) { try { t.dec.stdin.end(); } catch {} } }

  // --- shared MP3: restart the decoder at the right spot whenever playback changes ---
  function mediaChanged() {
    if (!rec.active) return;
    const at = nowSample();
    if (music) { if (music.dec) music.dec.kill('SIGKILL'); music.blocks = music.blocks.filter((b) => b.start < at); }
    music = { blocks: music ? music.blocks : [], next: at, dec: null, rest: Buffer.alloc(0) };
    if (media.kind !== 'mp3' || !media.playing) return;
    const file = path.join(MEDIA_DIR, media.src);
    if (!fs.existsSync(file)) return;
    const m = music;
    m.dec = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', currentPosition().toFixed(3), '-i', file, '-vn', '-f', 'f32le', '-ac', '2', '-ar', String(SR), 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    m.dec.stdout.on('data', (d) => {
      const all = Buffer.concat([m.rest, d]); const n = Math.floor(all.length / 8); m.rest = all.subarray(n * 8);
      const f = new Float32Array(n * 2); for (let i = 0; i < n * 2; i++) f[i] = all.readFloatLE(i * 4);
      pushBlock(m, f, n);
      // don't decode more than ~20 s ahead of the mix (keeps memory small on a 1 GB server)
      if (m.next - outPos > SR * 20) { m.dec.stdout.pause(); const t = setInterval(() => { if (m.next - outPos < SR * 10 || m !== music) { clearInterval(t); m.dec.stdout.resume(); } }, 500); }
    });
  }

  // --- the mixer: every 100 ms, mix everything up to (now - delay) and send it to the encoder ---
  function tick() {
    if (!state.active || !rec.active) return;
    const target = nowSample() - sessionSample(LIVE_DELAY_MS);
    if (target <= outPos) return;
    const frames = Math.min(target - outPos, SR * 2);
    const out = new Float32Array(frames * 2);
    const from = outPos, to = outPos + frames;
    for (const t of tracks.values()) {
      for (const b of t.blocks) {
        const s = Math.max(from, b.start), e = Math.min(to, b.start + b.frames);
        for (let i = s; i < e; i++) { const v = b.data[i - b.start] * 0.9; out[(i - from) * 2] += v; out[(i - from) * 2 + 1] += v; }
      }
      t.blocks = t.blocks.filter((b) => b.start + b.frames > to);
    }
    if (music) {
      for (const b of music.blocks) {
        const s = Math.max(from, b.start), e = Math.min(to, b.start + b.frames);
        for (let i = s; i < e; i++) { out[(i - from) * 2] += b.data[(i - b.start) * 2] * 0.8; out[(i - from) * 2 + 1] += b.data[(i - b.start) * 2 + 1] * 0.8; }
      }
      music.blocks = music.blocks.filter((b) => b.start + b.frames > to);
    }
    for (const s of sfx) {
      for (const b of s.blocks) {
        const st = Math.max(from, b.start), e = Math.min(to, b.start + b.frames);
        for (let i = st; i < e; i++) { out[(i - from) * 2] += b.data[(i - b.start) * 2] * s.vol; out[(i - from) * 2 + 1] += b.data[(i - b.start) * 2 + 1] * s.vol; }
      }
      s.blocks = s.blocks.filter((b) => b.start + b.frames > to);
    }
    for (let i = sfx.length - 1; i >= 0; i--) if (sfx[i].done && !sfx[i].blocks.length) sfx.splice(i, 1);
    outPos = to;
    if (enc && enc.stdin.writable) enc.stdin.write(Buffer.from(out.buffer));
  }

  function start(by) {
    if (state.active) return;
    fs.rmSync(LIVE_DIR, { recursive: true, force: true }); fs.mkdirSync(LIVE_DIR, { recursive: true });
    outPos = Math.max(0, nowSample() - sessionSample(LIVE_DELAY_MS));
    // drop audio older than where the stream starts
    for (const t of tracks.values()) t.blocks = t.blocks.filter((b) => b.start + b.frames > outPos);
    enc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'f32le', '-ar', String(SR), '-ac', '2', '-i', 'pipe:0',
      // gentle leveling of the whole mix (quiet and loud speakers come out closer), then a safety limiter
      '-af', 'dynaudnorm=f=250:g=15:p=0.9:m=4,alimiter=limit=0.95:level=disabled', '-c:a', 'aac', '-b:a', '128k',
      '-f', 'hls', '-hls_time', '4', '-hls_list_size', '8', '-hls_flags', 'delete_segments+independent_segments',
      '-hls_segment_filename', path.join(LIVE_DIR, 'seg%05d.ts'), path.join(LIVE_DIR, 'stream.m3u8')], { stdio: ['pipe', 'ignore', 'pipe'] });
    enc.stdin.on('error', () => {});
    enc.stderr.on('data', (d) => console.error('[live] ffmpeg:', String(d).trim()));
    enc.on('close', () => { enc = null; });
    Object.assign(state, { active: true, startedAt: Date.now(), by });
    timer = setInterval(tick, TICK_MS);
    mediaChanged();
    broadcast('live', state);
    console.log(`[live] started by ${by}`);
  }
  function stop(by) {
    if (!state.active) return;
    clearInterval(timer); timer = null;
    Object.assign(state, { active: false, stoppedBy: by });
    if (enc) { try { enc.stdin.end(); } catch {} } // ffmpeg writes the end of the playlist
    broadcast('live', state);
    console.log(`[live] stopped by ${by}`);
  }
  // clean up decoders when a recording session ends
  setInterval(() => { if (!rec.active && tracks.size) { for (const t of tracks.values()) if (t.dec) t.dec.kill('SIGKILL'); tracks.clear(); if (music && music.dec) music.dec.kill('SIGKILL'); music = null; } }, 5000);
  function playSfx(file, vol) {
    if (!state.active || !rec.active || !fs.existsSync(file)) return;
    const s = { blocks: [], next: nowSample(), dec: null, rest: Buffer.alloc(0), vol, done: false };
    s.dec = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vn', '-t', '120', '-f', 'f32le', '-ac', '2', '-ar', String(SR), 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    s.dec.stdout.on('data', (d) => {
      const all = Buffer.concat([s.rest, d]); const n = Math.floor(all.length / 8); s.rest = all.subarray(n * 8);
      const f = new Float32Array(n * 2); for (let i = 0; i < n * 2; i++) f[i] = all.readFloatLE(i * 4);
      s.blocks.push({ start: s.next, data: f, frames: n }); s.next += n;
    });
    s.dec.on('close', () => { s.done = true; });
    sfx.push(s);
    if (sfx.length > 12) { const old = sfx.shift(); if (old.dec) old.dec.kill('SIGKILL'); } // keep it bounded
  }
  function stopSfx() {
    const at = nowSample();
    for (const s of sfx) { if (s.dec) s.dec.kill('SIGKILL'); s.done = true; s.blocks = s.blocks.filter((b) => b.start < at).map((b) => (b.start + b.frames > at ? { ...b, frames: at - b.start } : b)); }
  }
  return { state, feed, endTrack, mediaChanged, start, stop, playSfx, stopSfx };
})();

// ---------- shared media ----------
function currentPosition() {
  return media.playing ? media.position + (Date.now() - media.updatedAt) / 1000 : media.position;
}

async function listLibrary() {
  let files = [];
  try { files = await fsp.readdir(MEDIA_DIR); } catch {}
  const out = [];
  for (const f of files) {
    if (f.endsWith('.json')) continue;
    let meta = {};
    try { meta = JSON.parse(await fsp.readFile(path.join(MEDIA_DIR, f + '.json'), 'utf8')); } catch {}
    let size = 0; try { size = (await fsp.stat(path.join(MEDIA_DIR, f))).size; } catch {}
    out.push({ file: f, title: meta.title || f, uploadedBy: meta.by || '', uploadedAt: meta.at || 0, size });
  }
  out.sort((a, b) => b.uploadedAt - a.uploadedAt);
  return out;
}

// ---------- listeners (the public /listen page) ----------
// Listeners give a name, check in every 20 s (so the studio can show how many are listening),
// and can send messages that appear in the studio's chat. Messages only work while live,
// are rate-limited, and hosts can block a listener's address with the same blocks as the room.
const listeners = new Map();      // clientId -> { name, ip, seen }
const listenerMsgs = new Map();   // msgId -> { ip, name }  (so a host can block the sender)
const lastListenerMsg = new Map(); // ip -> time of last message
let lastListenerCount = -1;
function cleanName(s) { return String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30); }
function listenerCount() { const now = Date.now(); for (const [id, l] of listeners) if (now - l.seen > 45000) listeners.delete(id); return listeners.size; }
function listenerList() { listenerCount(); return [...listeners].slice(0, 100).map(([id, l]) => ({ id, name: l.name, invited: pendingInvites.has(id) })); }
let lastListenerSig = '';
function announceListeners(force) {
  const list = listenerList(); const sig = JSON.stringify(list);
  if (force || sig !== lastListenerSig) { lastListenerSig = sig; broadcast('listeners', { count: listeners.size, list }); }
}

// ---- inviting a listener on air: a one-time pass that works instead of the room password ----
const invites = new Map();        // token -> { listenerId, name, by, expires }
const pendingInvites = new Map(); // listenerId -> token (until they accept or decline)
function inviteFor(token) {
  if (!/^inv_[a-f0-9]{32}$/.test(token || '')) return null;
  const i = invites.get(token);
  if (!i || i.expires < Date.now()) { invites.delete(token); return null; }
  return i;
}
setInterval(announceListeners, 10000);
async function handleListener(req, res, p) {
  const b = await readJson(req);
  const id = String(b.id || '').slice(0, 40);
  const name = cleanName(b.name);
  if (!/^[a-z0-9]{8,40}$/i.test(id)) return json(res, 400, { error: 'bad request' });
  if (name.length < 2) return json(res, 400, { error: 'Please enter a name (at least 2 letters).' });
  const banned = banLeft(req);
  if (p === '/api/listen/hello') {
    if (listeners.size > 2000 && !listeners.has(id)) return json(res, 200, { live: live.state.active }); // don't let this grow without bound
    listeners.set(id, { name, ip: clientIp(req), seen: Date.now() });
    announceListeners();
    const tok = pendingInvites.get(id); const inv = tok && inviteFor(tok);
    if (tok && !inv) pendingInvites.delete(id);
    return json(res, 200, { live: live.state.active, canChat: !banned, invite: inv && !banned ? { token: tok, by: inv.by } : null });
  }
  if (p === '/api/listen/decline') {
    const tok = pendingInvites.get(id);
    if (tok) { pendingInvites.delete(id); invites.delete(tok); broadcast('chat-system', { text: `${name} (listener) said no thanks to coming on air` }); announceListeners(true); }
    return json(res, 200, { ok: true });
  }
  if (p === '/api/listen/chat') {
    if (banned) return json(res, 403, { error: `You've been blocked from chat for ${banned} more minute${banned > 1 ? 's' : ''}.` });
    if (!live.state.active) return json(res, 409, { error: 'Chat opens when the show is live.' });
    const text = String(b.text || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, 300);
    if (!text) return json(res, 400, { error: 'Message is empty.' });
    const ip = clientIp(req); const last = lastListenerMsg.get(ip) || 0;
    if (Date.now() - last < 3000) return json(res, 429, { error: 'Slow down a little — one message every few seconds.' });
    lastListenerMsg.set(ip, Date.now());
    const msgId = crypto.randomBytes(6).toString('hex');
    listenerMsgs.set(msgId, { ip, name });
    if (listenerMsgs.size > 500) listenerMsgs.delete(listenerMsgs.keys().next().value);
    listeners.set(id, { name, ip, seen: Date.now() });
    broadcast('chat', { name, text, listener: true, listenerId: id, msgId, t: Date.now() });
    console.log(`[listener chat] ${name} (${ip}): ${text.slice(0, 80)}`);
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'not found' });
}

// ---------- removing people (room host or admin panel) ----------
function removePeer(target, byName, block, byIp) {
  block = block && BAN_MINUTES > 0;
  // An invited listener's pass stops working for rejoining once they're removed,
  // but still lets their browser finish uploading the audio it already recorded.
  if (target.invite) { const inv = invites.get(target.invite); if (inv) inv.revoked = true; }
  if (block && target.ip && target.ip !== byIp) bans.set(target.ip, Date.now() + BAN_MINUTES * 60000);
  send(target, 'kicked', { by: byName, minutes: block ? BAN_MINUTES : 0 });
  peers.delete(target.id);
  broadcast('leave', { id: target.id, removedBy: byName });
  setTimeout(() => { try { target.res.end(); } catch {} }, 200);
  console.log(`[kick] ${target.name} (${target.ip}) removed by ${byName}${block ? ` and blocked ${BAN_MINUTES} min` : ''}`);
}

// ---------- logo processing (same result as the installer's --logo) ----------
function ff(args) {
  return new Promise((resolve) => { const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'ignore' }); p.on('close', (c) => resolve(c === 0)); p.on('error', () => resolve(false)); });
}
async function installLogo(src, isSvg) {
  fs.mkdirSync(BRAND_DIR, { recursive: true });
  const tmp = path.join(BRAND_DIR, '.new'); fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp);
  if (isSvg) {
    fs.copyFileSync(src, path.join(tmp, 'logo.svg'));
  } else {
    if (!HAS_FFMPEG) throw new Error('ffmpeg is needed to process logo images');
    if (!(await ff(['-i', src, '-vf', "format=rgba,scale=-2:'min(400,ih)':flags=lanczos", '-frames:v', '1', '-update', '1', path.join(tmp, 'logo.png')]))) throw new Error("That file couldn't be read as an image. Use PNG, JPG, WebP or SVG.");
    for (const [name, size, inner] of [['favicon.png', 64, 54], ['apple-touch-icon.png', 180, 152]]) {
      await ff(['-f', 'lavfi', '-i', `color=c=0x1b1c19:s=${size}x${size},format=rgba`, '-i', src, '-filter_complex',
        `[1]format=rgba,scale=${inner}:${inner}:force_original_aspect_ratio=decrease:flags=lanczos[l];[0][l]overlay=(W-w)/2:(H-h)/2:format=auto`, '-frames:v', '1', '-update', '1', path.join(tmp, name)]);
    }
  }
  for (const f of BRAND_FILES) fs.rmSync(path.join(BRAND_DIR, f), { force: true });
  for (const f of fs.readdirSync(tmp)) fs.renameSync(path.join(tmp, f), path.join(BRAND_DIR, f));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------- sound board (/sound) ----------
// Big buttons that play a sound for everyone in the room, into the live stream if live,
// and onto a separate "Sound board" track in the recording (placed exactly when pressed).
const SOUNDS_FILE = path.join(SOUNDS_DIR, 'sounds.json');
let sounds = []; try { sounds = JSON.parse(fs.readFileSync(SOUNDS_FILE, 'utf8')); } catch {}
function saveSounds() { fs.writeFileSync(SOUNDS_FILE + '.tmp', JSON.stringify(sounds, null, 2)); fs.renameSync(SOUNDS_FILE + '.tmp', SOUNDS_FILE); }
const publicSounds = () => sounds.map(({ id, label, emoji, color, file, volume }) => ({ id, label, emoji, color, file, volume }));
function announceSounds() { broadcast('sounds', publicSounds()); }
const SOUND_EXTS = ['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.webm', '.opus'];
function cleanSoundFields(b, s) {
  if (b.label != null) s.label = String(b.label).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) || 'Sound';
  if (b.emoji != null) s.emoji = String(b.emoji).replace(/[<>]/g, '').trim().slice(0, 8);
  if (b.color != null && /^#[0-9a-f]{6}$/i.test(b.color)) s.color = b.color;
  if (b.volume != null) { const v = Number(b.volume); if (v >= 0 && v <= 2) s.volume = Math.round(v * 100) / 100; }
  return s;
}
async function saveSoundUpload(req) {
  const name = String(req.headers['x-filename'] || 'sound.mp3').toLowerCase();
  const ext = path.extname(name);
  if (!SOUND_EXTS.includes(ext)) throw new Error('Use an MP3, WAV, OGG, M4A, AAC or FLAC file.');
  let body; try { body = await readBody(req, 25 * 1024 * 1024); } catch { throw new Error('Sound files must be under 25 MB.'); }
  if (!body.length) throw new Error('That file is empty.');
  const file = crypto.randomBytes(8).toString('hex') + ext;
  fs.writeFileSync(path.join(SOUNDS_DIR, file), body);
  return file;
}
async function handleSoundboard(req, res, url, p) {
  if (p === '/api/admin/sound/list' && req.method === 'GET') return json(res, 200, { sounds: publicSounds(), rec: { active: rec.active, paused: rec.paused }, live: live.state.active, peers: peers.size });
  if (p === '/api/admin/sound/add' && req.method === 'POST') {
    if (sounds.length >= 60) return json(res, 400, { error: 'That\'s 60 buttons already — delete some first.' });
    let file; try { file = await saveSoundUpload(req); } catch (e) { return json(res, 400, { error: e.message }); }
    const meta = (() => { try { return JSON.parse(decodeURIComponent(String(req.headers['x-meta'] || '%7B%7D'))); } catch { return {}; } })();
    const s = cleanSoundFields(meta, { id: crypto.randomBytes(6).toString('hex'), label: 'Sound', emoji: '', color: '#8a9a4b', volume: 1, file });
    sounds.push(s); saveSounds(); announceSounds();
    return json(res, 200, { ok: true, sound: s });
  }
  const s = sounds.find((x) => x.id === url.searchParams.get('id'));
  if (!s) return json(res, 404, { error: 'That button no longer exists.' });
  if (p === '/api/admin/sound/update' && req.method === 'POST') {
    if (String(req.headers['content-type'] || '').startsWith('application/json')) cleanSoundFields(await readJson(req), s);
    else { // replacing the sound file itself
      let file; try { file = await saveSoundUpload(req); } catch (e) { return json(res, 400, { error: e.message }); }
      fs.rm(path.join(SOUNDS_DIR, s.file), { force: true }, () => {}); s.file = file;
    }
    saveSounds(); announceSounds();
    return json(res, 200, { ok: true, sound: s });
  }
  if (p === '/api/admin/sound/delete' && req.method === 'POST') {
    sounds = sounds.filter((x) => x !== s);
    fs.rm(path.join(SOUNDS_DIR, s.file), { force: true }, () => {}); // recordings keep their own copy
    saveSounds(); announceSounds();
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/sound/move' && req.method === 'POST') {
    const i = sounds.indexOf(s); const j = Math.max(0, Math.min(sounds.length - 1, i + (url.searchParams.get('dir') === 'left' ? -1 : 1)));
    sounds.splice(i, 1); sounds.splice(j, 0, s); saveSounds(); announceSounds();
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/sound/play' && req.method === 'POST') {
    const at = rec.active ? Date.now() - rec.startedAt : null;
    broadcast('sfx', { id: s.id, file: s.file, volume: s.volume, label: s.label });
    if (rec.active && !rec.paused) {
      const own = path.join(REC_DIR, rec.sessionId, 'sfx-' + s.file);
      if (!fs.existsSync(own)) { try { fs.copyFileSync(path.join(SOUNDS_DIR, s.file), own); } catch {} }
      withManifest(rec.sessionId, (m) => { (m.sfx = m.sfx || []).push({ at, kind: 'play', id: s.id, label: s.label, file: s.file, volume: s.volume }); }).catch(() => {});
      live.playSfx(path.join(SOUNDS_DIR, s.file), s.volume);
    }
    return json(res, 200, { ok: true, recorded: rec.active && !rec.paused, live: live.state.active });
  }
  return json(res, 404, { error: 'not found' });
}
function stopAllSounds() {
  broadcast('sfx-stop', {});
  if (rec.active) withManifest(rec.sessionId, (m) => { (m.sfx = m.sfx || []).push({ at: Date.now() - rec.startedAt, kind: 'stop' }); }).catch(() => {});
  live.stopSfx();
}

// ---------- admin panel API (/admin) ----------
function saveOverrides(changes) {
  let cur = {}; try { cur = JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf8')); } catch {}
  Object.assign(cur, changes);
  fs.writeFileSync(OVERRIDES_FILE + '.tmp', JSON.stringify(cur, null, 2), { mode: 0o600 });
  fs.renameSync(OVERRIDES_FILE + '.tmp', OVERRIDES_FILE);
}
function dirSize(dir) {
  let n = 0;
  try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); n += e.isDirectory() ? dirSize(f) : fs.statSync(f).size; } } catch {}
  return n;
}
async function handleAdmin(req, res, url, p) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  if (p === '/api/admin/login' && req.method === 'POST') {
    if (!ADMIN_PASSWORD) return json(res, 403, { error: 'No host password is set. Set one with:  sudo bash deploy/setup.sh --host-password "..."' });
    const lock = lockedOut(req);
    if (lock) return json(res, 429, { error: `Too many wrong tries — wait ${lock} minute${lock > 1 ? 's' : ''}.` });
    const b = await readJson(req);
    if (!same(String(b.password || ''), ADMIN_PASSWORD)) { noteFailure(req, 5, 15); return json(res, 401, { error: 'Wrong host password.' }); }
    failures.delete(clientIp(req));
    const token = crypto.randomBytes(24).toString('hex');
    adminSessions.set(token, Date.now() + 12 * 3600e3);
    res.setHeader('Set-Cookie', `ps_admin=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${secure}`);
    console.log(`[admin] signed in from ${clientIp(req)}`);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/logout' && req.method === 'POST') {
    const m = /(?:^|;\s*)ps_admin=([a-f0-9]{48})/.exec(req.headers.cookie || ''); if (m) adminSessions.delete(m[1]);
    res.setHeader('Set-Cookie', `ps_admin=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
    return json(res, 200, { ok: true });
  }
  if (!adminSession(req)) return json(res, 401, { error: 'signed out', needsPassword: !!ADMIN_PASSWORD });
  // Same-site cookie + a custom header on every change = no cross-site request can act as you
  if (req.method !== 'GET' && req.headers['x-admin'] !== '1') return json(res, 403, { error: 'bad request' });

  if (p === '/api/admin/status' && req.method === 'GET') {
    let disk = null;
    try { const s = fs.statfsSync(DATA_DIR); disk = { total: s.blocks * s.bsize, free: s.bavail * s.bsize }; } catch {}
    const now = Date.now();
    const recordings = (await listRecordings()).map((r) => ({ ...r, bytes: dirSize(path.join(REC_DIR, r.id)) }));
    return json(res, 200, {
      settings: { roomName: ROOM_NAME, roomPassword: ROOM_PASSWORD, accent: ACCENT_COLOR, maxPeers: MAX_PEERS, banMinutes: BAN_MINUTES, maxMp3Mb: MAX_MP3_MB, liveDelaySec: Math.round(LIVE_DELAY_MS / 1000) },
      peers: [...peers.values()].map((x) => ({ id: x.id, name: x.name, host: !!x.admin, joinedAt: x.joinedAt, mic: x.mic, cam: x.cam })),
      listeners: (listenerCount(), [...listeners.values()].map((l) => l.name)),
      bans: [...bans].filter(([, u]) => u > now).map(([ip, u]) => ({ ip, minutesLeft: Math.ceil((u - now) / 60000) })),
      rec, live: live.state, media: { kind: media.kind, title: media.title, playing: media.playing },
      recordings, mediaBytes: dirSize(MEDIA_DIR), disk,
      server: { uptimeSec: Math.round((now - STARTED_AT) / 1000), memMb: Math.round(process.memoryUsage().rss / 1048576), sysFreeMb: Math.round(os.freemem() / 1048576), sysTotalMb: Math.round(os.totalmem() / 1048576), node: process.version, ffmpeg: HAS_FFMPEG },
      customLogo: [...BRAND_FILES].some((f) => fs.existsSync(path.join(BRAND_DIR, f))),
    });
  }
  if (p === '/api/admin/settings' && req.method === 'POST') {
    const b = await readJson(req); const changes = {};
    const num = (v, lo, hi) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
    if (b.roomName != null) { const v = String(b.roomName).trim().slice(0, 60); if (!v) return json(res, 400, { error: 'Studio name can\'t be empty.' }); ROOM_NAME = v; changes.ROOM_NAME = v; }
    if (b.accent != null) { if (!/^#[0-9a-f]{6}$/i.test(b.accent)) return json(res, 400, { error: 'Color must look like #8a9a4b.' }); ACCENT_COLOR = b.accent; changes.ACCENT_COLOR = b.accent; }
    if (b.roomPassword != null) {
      const v = String(b.roomPassword);
      if (v && ADMIN_PASSWORD && v === ADMIN_PASSWORD) return json(res, 400, { error: 'Room password must be different from the host password.' });
      ROOM_PASSWORD = v; changes.ROOM_PASSWORD = v;
    }
    if (b.adminPassword != null) {
      const v = String(b.adminPassword);
      if (v.length < 8) return json(res, 400, { error: 'Host password needs at least 8 characters.' });
      if (v === ROOM_PASSWORD) return json(res, 400, { error: 'Host password must be different from the room password.' });
      ADMIN_PASSWORD = v; changes.ADMIN_PASSWORD = v;
    }
    if (b.maxPeers != null) { const n = num(b.maxPeers, 2, 8); if (n == null) return json(res, 400, { error: 'People limit must be 2–8.' }); MAX_PEERS = n; changes.MAX_PEERS = String(n); }
    if (b.banMinutes != null) { const n = num(b.banMinutes, 0, 1440); if (n == null) return json(res, 400, { error: 'Block length must be 0–1440 minutes.' }); BAN_MINUTES = n; changes.BAN_MINUTES = String(n); }
    if (b.maxMp3Mb != null) { const n = num(b.maxMp3Mb, 1, 2000); if (n == null) return json(res, 400, { error: 'MP3 limit must be 1–2000 MB.' }); MAX_MP3_MB = n; changes.MAX_MP3_MB = String(n); }
    if (b.liveDelaySec != null) { const n = num(b.liveDelaySec, 3, 30); if (n == null) return json(res, 400, { error: 'Live delay must be 3–30 seconds.' }); LIVE_DELAY_MS = n * 1000; changes.LIVE_DELAY_MS = String(n * 1000); }
    saveOverrides(changes);
    broadcast('config', publicConfig());
    console.log(`[admin] changed ${Object.keys(changes).join(', ') || 'nothing'}`);
    return json(res, 200, { ok: true, changed: Object.keys(changes) });
  }
  if (p === '/api/admin/kick' && req.method === 'POST') {
    const b = await readJson(req); const t = peers.get(b.id);
    if (!t) return json(res, 404, { error: 'They already left.' });
    removePeer(t, 'the admin', !!b.block, '');
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/unblock' && req.method === 'POST') {
    const b = await readJson(req);
    if (b.all) bans.clear(); else bans.delete(String(b.ip || ''));
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/logo' && req.method === 'POST') {
    const name = String(req.headers['x-filename'] || 'logo').toLowerCase();
    let body; try { body = await readBody(req, 10 * 1024 * 1024); } catch { return json(res, 413, { error: 'Logo must be under 10 MB.' }); }
    const isSvg = name.endsWith('.svg') || body.subarray(0, 300).toString('utf8').includes('<svg');
    const tmp = path.join(CACHE_DIR, 'upload-logo-' + crypto.randomBytes(4).toString('hex') + (isSvg ? '.svg' : ''));
    fs.writeFileSync(tmp, body);
    try { await installLogo(tmp, isSvg); } catch (e) { return json(res, 400, { error: e.message }); } finally { fs.rmSync(tmp, { force: true }); }
    broadcast('config', publicConfig());
    console.log('[admin] new logo installed');
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/logo/reset' && req.method === 'POST') {
    for (const f of BRAND_FILES) fs.rmSync(path.join(BRAND_DIR, f), { force: true });
    broadcast('config', publicConfig());
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/live/stop' && req.method === 'POST') { live.stop('the admin'); return json(res, 200, live.state); }
  if (p === '/api/admin/sound/stop' && req.method === 'POST') { stopAllSounds(); return json(res, 200, { ok: true }); }
  if (p.startsWith('/api/admin/sound')) return handleSoundboard(req, res, url, p);
  if (p === '/api/admin/rec/stop' && req.method === 'POST') {
    if (rec.active) {
      const sid = rec.sessionId; const pauses = closePauses(rec.pauses, Date.now() - rec.startedAt);
      rec = { ...rec, active: false, paused: false, pauses, stoppedBy: 'the admin' };
      await withManifest(sid, (m) => { m.stoppedAt = Date.now(); m.pauses = pauses; });
      saveRec(); broadcast('rec', rec);
      if (live.state.active) live.stop('the admin');
    }
    return json(res, 200, rec);
  }
  return json(res, 404, { error: 'not found' });
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    // --- public, no auth ---
    if (p === '/api/config') return json(res, 200, publicConfig());
    if (p === '/admin' || p === '/admin/') return serveFile(req, res, path.join(PUBLIC_DIR, 'admin.html'));
    if (p === '/sound' || p === '/sound/') return serveFile(req, res, path.join(PUBLIC_DIR, 'sound.html'));
    if (p.startsWith('/api/admin/')) return handleAdmin(req, res, url, p);
    // ---- public live stream (HLS) — this is the Playback URL for RSS.com / Podcasting 2.0 apps ----
    if (p === '/listen') return serveFile(req, res, path.join(PUBLIC_DIR, 'listen.html'));
    if (p === '/api/live') { res.setHeader('Access-Control-Allow-Origin', '*'); return json(res, 200, { active: live.state.active, startedAt: live.state.startedAt, name: ROOM_NAME }); }
    if (p.startsWith('/api/listen/') && req.method === 'POST') return handleListener(req, res, p);
    if (p.startsWith('/live/') && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Range');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      const f = path.basename(p);
      if (!/^(stream\.m3u8|seg\d+\.ts)$/.test(f)) { res.writeHead(404); return res.end(); }
      const isList = f.endsWith('.m3u8');
      MIME['.m3u8'] = 'application/vnd.apple.mpegurl'; MIME['.ts'] = 'video/mp2t';
      return serveFile(req, res, path.join(LIVE_DIR, f), { cache: isList ? 'no-cache, no-store' : 'public, max-age=60' });
    }
    if (req.method === 'GET' && /^\/brand\/(logo|favicon|apple-touch-icon)$/.test(p)) {
      // custom logo / icons if they were installed, otherwise the built-in mic icon
      const which = p.slice(7);
      const names = which === 'logo' ? ['logo.svg', 'logo.png'] : [which + '.png'];
      for (const f of names) if (fs.existsSync(path.join(BRAND_DIR, f))) return serveFile(req, res, path.join(BRAND_DIR, f));
      return serveFile(req, res, path.join(PUBLIC_DIR, 'icon.svg'));
    }
    if (req.method === 'GET' && BRAND_FILES.has(p.slice(1)) && fs.existsSync(path.join(BRAND_DIR, p.slice(1)))) {
      return serveFile(req, res, path.join(BRAND_DIR, p.slice(1)));
    }
    if (p === '/api/time') return json(res, 200, { t: Date.now() });
    if (req.method === 'GET' && (p === '/' || /^\/[\w.-]+\.(js|css|svg|png|ico|html)$/.test(p))) {
      const f = p === '/' ? 'index.html' : p.slice(1);
      return serveFile(req, res, path.join(PUBLIC_DIR, f));
    }

    if (!p.startsWith('/api/') && !p.startsWith('/media/') && !p.startsWith('/rec/') && !p.startsWith('/sfx/')) { res.writeHead(404); return res.end('Not found'); }
    const lock = lockedOut(req);
    if (lock) return json(res, 429, { error: `Too many wrong passwords — try again in ${lock} minute${lock > 1 ? 's' : ''}.` });
    const usedPass = inviteFor(keyOf(req, url));
    const finishingUpload = usedPass && usedPass.revoked && (p === '/api/rec/chunk' || p === '/api/rec/finish');
    if (!finishingUpload && !authorized(req, url)) { noteFailure(req, 20, 10); return json(res, 401, { error: 'wrong room password' }); }

    // --- live events (Server-Sent Events) ---
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 2000\n\n');
      const banned = banLeft(req);
      if (banned && !(ADMIN_PASSWORD && isAdmin(req, url))) {
        res.write(`event: kicked\ndata: ${JSON.stringify({ banned: true, minutes: banned })}\n\n`);
        return res.end();
      }
      if (peers.size >= MAX_PEERS) {
        res.write(`event: full\ndata: ${JSON.stringify({ max: MAX_PEERS })}\n\n`);
        return res.end();
      }
      const id = crypto.randomBytes(6).toString('hex');
      const name = String(url.searchParams.get('name') || 'Guest').slice(0, 40);
      const inv = inviteFor(keyOf(req, url));
      const peer = { id, name, res, joinedAt: Date.now(), mic: true, cam: true, admin: isAdmin(req, url), ip: clientIp(req), invite: inv ? keyOf(req, url) : null };
      if (inv) { pendingInvites.delete(inv.listenerId); broadcast('chat-system', { text: `🎙 ${name} (listener) joined the show` }); }
      const others = [...peers.values()].map((x) => ({ id: x.id, name: x.name, mic: x.mic, cam: x.cam }));
      peers.set(id, peer);
      send(peer, 'hello', { id, admin: peer.admin, listeners: { count: listenerCount(), list: listenerList() }, peers: others, media: { ...media, position: currentPosition(), updatedAt: Date.now() }, rec, live: live.state, sounds: publicSounds(), iceServers: iceServers(id), serverTime: Date.now() });
      broadcast('join', { id, name }, id);
      console.log(`[join] ${name} (${id}) — ${peers.size} in room`);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
      req.on('close', () => {
        clearInterval(ping);
        if (peers.get(id) === peer) {
          peers.delete(id);
          broadcast('leave', { id });
          console.log(`[leave] ${name} (${id}) — ${peers.size} in room`);
        }
      });
      return;
    }

    if (p === '/api/kick' && req.method === 'POST') {
      const b = await readJson(req);
      const who = peers.get(b.from);
      if (!who) return json(res, 404, { error: 'not joined' });
      if (!who.admin || !isAdmin(req, url)) return json(res, 403, { error: 'only a host can remove people' });
      const target = peers.get(b.target);
      if (!target) return json(res, 404, { error: 'they already left' });
      if (target.id === who.id) return json(res, 400, { error: "you can't remove yourself" });
      removePeer(target, who.name, !!b.block, who.ip);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/invite-listener' && req.method === 'POST') {
      const b = await readJson(req);
      const who = peers.get(b.from);
      if (!who) return json(res, 404, { error: 'not joined' });
      if (!who.admin || !isAdmin(req, url)) return json(res, 403, { error: 'only a host can invite listeners on air' });
      listenerCount();
      const l = listeners.get(String(b.listenerId || ''));
      if (!l) return json(res, 404, { error: 'That listener has left.' });
      if (peers.size >= MAX_PEERS) return json(res, 409, { error: `The room is full (${MAX_PEERS} people). Remove someone first.` });
      const old = pendingInvites.get(b.listenerId); if (old) invites.delete(old);
      const token = 'inv_' + crypto.randomBytes(16).toString('hex');
      invites.set(token, { listenerId: b.listenerId, name: l.name, by: who.name, expires: Date.now() + 3 * 3600e3 });
      pendingInvites.set(b.listenerId, token);
      broadcast('chat-system', { text: `${who.name} invited 🎧 ${l.name} on air — waiting for them to accept` });
      announceListeners(true);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/block-listener' && req.method === 'POST') {
      const b = await readJson(req);
      const who = peers.get(b.from);
      if (!who) return json(res, 404, { error: 'not joined' });
      if (!who.admin || !isAdmin(req, url)) return json(res, 403, { error: 'only a host can block listeners' });
      const m = listenerMsgs.get(String(b.msgId || ''));
      if (!m) return json(res, 404, { error: 'that message is too old to block from' });
      const mins = Math.max(BAN_MINUTES, 60);
      bans.set(m.ip, Date.now() + mins * 60000);
      for (const [id, l] of listeners) if (l.ip === m.ip) listeners.delete(id);
      broadcast('chat-system', { text: `${m.name} (listener) was blocked from chat by ${who.name} for ${mins} minutes` });
      return json(res, 200, { ok: true, minutes: mins });
    }

    if (p === '/api/signal' && req.method === 'POST') {
      const b = await readJson(req);
      const to = peers.get(b.to);
      if (!peers.has(b.from) || !to) return json(res, 404, { error: 'peer gone' });
      send(to, 'signal', { from: b.from, data: b.data });
      return json(res, 200, { ok: true });
    }

    if (p === '/api/state' && req.method === 'POST') {
      const b = await readJson(req);
      const who = peers.get(b.from);
      if (!who) return json(res, 404, { error: 'not joined' });
      who.mic = !!b.mic; who.cam = !!b.cam;
      broadcast('peerstate', { id: who.id, mic: who.mic, cam: who.cam }, who.id);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/chat' && req.method === 'POST') {
      const b = await readJson(req);
      const from = peers.get(b.from);
      if (!from) return json(res, 404, { error: 'not joined' });
      broadcast('chat', { name: from.name, text: String(b.text || '').slice(0, 500), t: Date.now() });
      return json(res, 200, { ok: true });
    }

    if (p === '/api/media' && req.method === 'POST') {
      const b = await readJson(req);
      const who = peers.get(b.from);
      if (!who) return json(res, 404, { error: 'not joined' });
      const now = Date.now();
      const pos = Math.max(0, Number(b.position) || 0);
      switch (b.action) {
        case 'youtube':
          if (!/^[\w-]{11}$/.test(b.videoId || '')) return json(res, 400, { error: 'bad video id' });
          media = { kind: 'youtube', src: b.videoId, title: String(b.title || '').slice(0, 200), playing: true, position: Math.max(0, Number(b.start) || 0), updatedAt: now, by: who.name };
          break;
        case 'mp3': {
          const f = path.basename(String(b.file || ''));
          if (!fs.existsSync(path.join(MEDIA_DIR, f))) return json(res, 404, { error: 'no such file' });
          media = { kind: 'mp3', src: f, title: String(b.title || f).slice(0, 200), playing: true, position: 0, updatedAt: now, by: who.name };
          break;
        }
        case 'play': media = { ...media, playing: true, position: b.position != null ? pos : currentPosition(), updatedAt: now, by: who.name }; break;
        case 'pause': media = { ...media, playing: false, position: b.position != null ? pos : currentPosition(), updatedAt: now, by: who.name }; break;
        case 'seek': media = { ...media, position: pos, updatedAt: now, by: who.name }; break;
        case 'stop': media = { kind: null, src: null, title: '', playing: false, position: 0, updatedAt: now, by: who.name }; break;
        default: return json(res, 400, { error: 'bad action' });
      }
      broadcast('media', media);
      logMedia();
      live.mediaChanged();
      return json(res, 200, { ok: true });
    }

    if (p === '/api/library' && req.method === 'GET') return json(res, 200, await listLibrary());

    if (p === '/api/upload' && req.method === 'POST') {
      const title = String(url.searchParams.get('title') || 'audio').slice(0, 200);
      const by = String(url.searchParams.get('by') || '').slice(0, 40);
      const extIn = path.extname(title).toLowerCase();
      const ext = ['.mp3', '.m4a', '.ogg', '.wav', '.flac'].includes(extIn) ? extIn : '.mp3';
      const file = `${safeName(title.replace(/\.[^.]+$/, ''), 60)}-${crypto.randomBytes(3).toString('hex')}${ext}`;
      const dest = path.join(MEDIA_DIR, file);
      let size = 0; let aborted = false;
      const out = fs.createWriteStream(dest);
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_MP3_MB * 1024 * 1024 && !aborted) { aborted = true; req.unpipe(out); out.destroy(); fs.rm(dest, () => {}); json(res, 413, { error: `file is larger than ${MAX_MP3_MB} MB` }); req.destroy(); }
      });
      req.pipe(out);
      out.on('finish', async () => {
        if (aborted) return;
        await fsp.writeFile(dest + '.json', JSON.stringify({ title: title.replace(/\.[^.]+$/, ''), by, at: Date.now() }));
        broadcast('library', await listLibrary());
        json(res, 200, { ok: true, file });
      });
      return;
    }

    if (p.startsWith('/api/library/') && req.method === 'DELETE') {
      const f = path.basename(decodeURIComponent(p.slice('/api/library/'.length)));
      if (media.kind === 'mp3' && media.src === f) return json(res, 409, { error: 'that track is playing right now' });
      await fsp.rm(path.join(MEDIA_DIR, f), { force: true });
      await fsp.rm(path.join(MEDIA_DIR, f + '.json'), { force: true });
      broadcast('library', await listLibrary());
      return json(res, 200, { ok: true });
    }

    if (p.startsWith('/sfx/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const f = path.basename(decodeURIComponent(p.slice('/sfx/'.length)));
      if (!/^[a-f0-9]{16}\.[a-z0-9]{2,5}$/.test(f)) { res.writeHead(404); return res.end(); }
      MIME['.aac'] = 'audio/aac'; MIME['.opus'] = 'audio/ogg';
      return serveFile(req, res, path.join(SOUNDS_DIR, f), { cache: 'private, max-age=86400' });
    }
    if (p.startsWith('/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const f = path.basename(decodeURIComponent(p.slice('/media/'.length)));
      if (f.endsWith('.json')) { res.writeHead(404); return res.end(); }
      return serveFile(req, res, path.join(MEDIA_DIR, f), { cache: 'private, max-age=3600' });
    }

    // --- recording ---
    if (p === '/api/rec/start' && req.method === 'POST') {
      const b = await readJson(req);
      const who = peers.get(b.from);
      if (!who) return json(res, 404, { error: 'not joined' });
      if (!rec.active) {
        let sessionId = sessionStamp();
        while (fs.existsSync(path.join(REC_DIR, sessionId))) { await new Promise((r) => setTimeout(r, 1000)); sessionId = sessionStamp(); }
        await fsp.mkdir(path.join(REC_DIR, sessionId), { recursive: true });
        rec = { active: true, paused: false, pauses: [], sessionId, startedAt: Date.now(), by: who.name };
        await withManifest(sessionId, (m) => { m.startedAt = rec.startedAt; m.startedBy = who.name; m.media = []; });
        logMedia(); // whatever is already playing when recording starts
        saveRec();
        broadcast('rec', rec);
        console.log(`[rec] started ${sessionId} by ${who.name}`);
      }
      return json(res, 200, rec);
    }
    if (p === '/api/rec/stop' && req.method === 'POST') {
      const b = await readJson(req);
      const who = peers.get(b.from);
      if (!who) return json(res, 404, { error: 'not joined' });
      if (rec.active) {
        const sid = rec.sessionId;
        const pauses = closePauses(rec.pauses, Date.now() - rec.startedAt);
        rec = { ...rec, active: false, paused: false, pauses, stoppedBy: who.name };
        await withManifest(sid, (m) => { m.stoppedAt = Date.now(); m.pauses = pauses; });
        saveRec();
        broadcast('rec', rec);
        console.log(`[rec] stopped ${sid} by ${who.name}`);
        if (live.state.active) live.stop(who.name); // the live stream is built from the recording
      }
      return json(res, 200, rec);
    }
    if ((p === '/api/rec/pause' || p === '/api/rec/resume') && req.method === 'POST') {
      const b = await readJson(req);
      const who = peers.get(b.from);
      if (!who) return json(res, 404, { error: 'not joined' });
      if (!rec.active) return json(res, 409, { error: 'not recording' });
      const at = Date.now() - rec.startedAt; // ms into the session
      const pauses = (rec.pauses || []).map((x) => ({ ...x }));
      const open = pauses.length && pauses[pauses.length - 1].end == null;
      if (p === '/api/rec/pause' && !open) pauses.push({ start: at, end: null });
      if (p === '/api/rec/resume' && open) pauses[pauses.length - 1].end = at;
      rec = { ...rec, paused: p === '/api/rec/pause', pauses, pausedBy: who.name };
      await withManifest(rec.sessionId, (m) => { m.pauses = pauses; });
      saveRec();
      broadcast('rec', rec);
      console.log(`[rec] ${rec.paused ? 'paused' : 'resumed'} ${rec.sessionId} by ${who.name}`);
      return json(res, 200, rec);
    }
    if ((p === '/api/live/start' || p === '/api/live/stop') && req.method === 'POST') {
      const b = await readJson(req);
      const who = peers.get(b.from);
      if (!who) return json(res, 404, { error: 'not joined' });
      if (!who.admin || !isAdmin(req, url)) return json(res, 403, { error: 'only a host can go live' });
      if (p === '/api/live/stop') { live.stop(who.name); return json(res, 200, live.state); }
      if (!HAS_FFMPEG) return json(res, 501, { error: 'ffmpeg is not installed on the server' });
      if (!rec.active) { // the live mix is built from the recording, so start recording too
        let sessionId = sessionStamp();
        while (fs.existsSync(path.join(REC_DIR, sessionId))) { await new Promise((r) => setTimeout(r, 1000)); sessionId = sessionStamp(); }
        await fsp.mkdir(path.join(REC_DIR, sessionId), { recursive: true });
        rec = { active: true, paused: false, pauses: [], sessionId, startedAt: Date.now(), by: who.name };
        await withManifest(sessionId, (m) => { m.startedAt = rec.startedAt; m.startedBy = who.name; m.media = []; });
        logMedia(); saveRec(); broadcast('rec', rec);
        console.log(`[rec] started ${sessionId} by ${who.name} (going live)`);
      }
      live.start(who.name);
      return json(res, 200, live.state);
    }
    if (p === '/api/rec/chunk' && req.method === 'POST') return handleChunk(req, res, url);
    if (p === '/api/rec/finish' && req.method === 'POST') {
      const session = url.searchParams.get('session'); const track = url.searchParams.get('track');
      if (!validSession(session) || !validTrack(track)) return json(res, 400, { error: 'bad params' });
      const w = trackWriters.get(`${session}/${track}`);
      if (w) await w.chain;
      await withManifest(session, (m) => { const t = m.tracks.find((x) => x.track === track); if (t) t.done = true; });
      trackWriters.delete(`${session}/${track}`);
      live.endTrack(`${session}/${track}`);
      compressTrack(session, track);
      broadcast('recordings', {});
      return json(res, 200, { ok: true });
    }
    if (p === '/api/recordings' && req.method === 'GET') return json(res, 200, await listRecordings());
    if (p.startsWith('/api/recordings/') && req.method === 'DELETE') {
      const s = p.slice('/api/recordings/'.length);
      if (!validSession(s)) return json(res, 400, { error: 'bad session' });
      if (rec.active && rec.sessionId === s) return json(res, 409, { error: 'that session is still recording' });
      await fsp.rm(path.join(REC_DIR, s), { recursive: true, force: true });
      broadcast('recordings', {});
      return json(res, 200, { ok: true });
    }
    // /rec/<session>/<file>?format=original|wav|flac
    if (p.startsWith('/rec/') && req.method === 'GET') {
      const [, , session, fileRaw] = p.split('/');
      const file = path.basename(decodeURIComponent(fileRaw || ''));
      if (!validSession(session)) { res.writeHead(404); return res.end(); }
      if (file === 'manifest.json') return serveFile(req, res, path.join(REC_DIR, session, file), { download: `${session}_manifest.json` });
      let m; try { m = JSON.parse(await fsp.readFile(path.join(REC_DIR, session, 'manifest.json'), 'utf8')); } catch { res.writeHead(404); return res.end(); }
      const level = url.searchParams.get('level') === '1';
      if (file === 'shared-audio' || file === 'soundboard') return renderShared(req, res, session, m, url.searchParams.get('format'), file, level);
      if (file === 'all.zip') return downloadAll(req, res, session, m, url.searchParams.get('format'), url.searchParams.get('clean'), level);
      const t = m.tracks.find((x) => x.file === file);
      if (!t) { res.writeHead(404); return res.end('Not found'); }
      const format = url.searchParams.get('format') || 'original';
      if (format === 'wav' || format === 'flac') return convert(req, res, session, m, t, format, url.searchParams.get('clean'), level);
      return serveFile(req, res, path.join(REC_DIR, session, t.file), { download: `${session}_${t.file}` });
    }

    res.writeHead(404); res.end('Not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'server error' }); else res.end();
  }
});

server.requestTimeout = 0; // long uploads and SSE
server.headersTimeout = 60000;
server.listen(PORT, HOST, () => {
  console.log(`${ROOM_NAME} listening on http://${HOST}:${PORT}  (data: ${DATA_DIR}, ffmpeg: ${HAS_FFMPEG ? 'yes' : 'no'}, TURN: ${TURN_HOST ? TURN_HOST : 'off'})`);
});

process.on('SIGTERM', () => { console.log('shutting down'); process.exit(0); });
