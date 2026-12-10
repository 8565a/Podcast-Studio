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
const { spawn, spawnSync } = require('child_process');

// ---------- config ----------
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';
const ROOM_NAME = process.env.ROOM_NAME || 'Podcast Studio';
const ROOM_PASSWORD = process.env.ROOM_PASSWORD || '';
// Anyone who signs in with ADMIN_PASSWORD (instead of the room password) is a host and can remove people.
// If it isn't set, everyone in the room can remove people.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const BAN_MINUTES = parseInt(process.env.BAN_MINUTES || '15', 10);
const bans = new Map(); // ip -> until (ms)
const MAX_PEERS = parseInt(process.env.MAX_PEERS || '5', 10);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const TURN_HOST = process.env.TURN_HOST || '';
const TURN_SECRET = process.env.TURN_SECRET || '';
const MAX_MP3_MB = parseInt(process.env.MAX_MP3_MB || '150', 10);

const PUBLIC_DIR = path.join(__dirname, 'public');
const REC_DIR = path.join(DATA_DIR, 'recordings');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(REC_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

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
function isAdmin(req, url) { return ADMIN_PASSWORD ? same(keyOf(req, url), ADMIN_PASSWORD) : true; }
function authorized(req, url) {
  if (!ROOM_PASSWORD) return true;
  const key = keyOf(req, url);
  return same(key, ROOM_PASSWORD) || (!!ADMIN_PASSWORD && same(key, ADMIN_PASSWORD));
}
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
      shared: shared.length ? { count: new Set(shared.map((s) => s.src)).size, titles: [...new Set(shared.map((s) => s.title || s.src))] } : null, youtube });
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
      w = { next: m.chunks || 0, pending: new Map(), chain: Promise.resolve(), file: path.join(dir, m.file) };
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
      w = { next: 0, pending: new Map(), chain: Promise.resolve(), file: path.join(dir, file) };
    }
    trackWriters.set(key, w);
  }

  if (seq < w.next || w.pending.has(seq)) return json(res, 200, { ok: true, dup: true });
  w.pending.set(seq, body);
  w.chain = w.chain.then(async () => {
    while (w.pending.has(w.next)) {
      const buf = w.pending.get(w.next); w.pending.delete(w.next);
      await fsp.appendFile(w.file, buf);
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

async function convert(req, res, session, m, t, format, clean) {
  if (!HAS_FFMPEG) { res.writeHead(501); return res.end('ffmpeg is not installed on the server'); }
  if (activeConversions >= MAX_CONVERSIONS) { res.writeHead(503, { 'Retry-After': '10' }); return res.end('Server is busy converting other tracks; try again in a moment.'); }
  activeConversions++;
  const src = path.join(REC_DIR, session, t.file);
  const base = t.file.replace(/\.[^.]+$/, '');
  const ext = format === 'flac' ? 'flac' : 'wav';
  const lossless = /\.(pcm|flac)$/.test(t.file);
  const args = ['-hide_banner', '-loglevel', 'error', ...inputArgs(src), '-vn', '-ac', '1', '-ar', '48000'];
  // Line the track up with the session start, then cut out paused stretches.
  // Every track is cut at the same session times, so they stay in sync.
  const filters = [];
  if (clean !== 'light' && clean !== 'strong') clean = '';
  if (t.offsetMs > 0) filters.push(`adelay=${t.offsetMs}|${t.offsetMs}`);
  const cut = pauseCutFilter(m);
  if (cut) filters.push(cut);
  if (filters.length) args.push('-af', filters.join(','));
  if (ext === 'flac') args.push('-c:a', 'flac', ...(lossless ? ['-sample_fmt', 's32', '-bits_per_raw_sample', '24'] : []));
  else args.push('-c:a', lossless ? 'pcm_s24le' : 'pcm_s16le');
  const outName = `${session}_${base}${clean ? '_' + clean + '-nr' : ''}.${ext}`;
  const out = path.join(CACHE_DIR, outName);
  const done = () => { activeConversions--; };
  // Reuse a finished conversion if the source hasn't changed since
  fsp.stat(out).then(async (o) => {
    const si = await fsp.stat(src);
    if (o.mtimeMs >= si.mtimeMs && t.done) { done(); return serveFile(req, res, out, { download: outName }); }
    throw new Error('stale');
  }).catch(async () => {
    const tmp = out + '.' + crypto.randomBytes(3).toString('hex') + '.part';
    if (clean) {
      const nf = await measureNoiseFloor(src);
      const af = args.indexOf('-af');
      const chain = cleanFilter(clean, nf);
      if (af >= 0) args[af + 1] = chain + ',' + args[af + 1];
      else { const at = args.indexOf('-c:a'); args.splice(at, 0, '-af', chain); }
      console.log(`[nr] ${t.file}: noise floor ${nf} dB, ${clean}`);
    }
    args.push('-y', '-f', ext, tmp);
    const ff = spawn('nice', ['-n', '5', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    ff.stderr.on('data', (d) => { err += d; });
    res.on('close', () => { if (ff.exitCode === null) ff.kill('SIGKILL'); });
    ff.on('close', async (code) => {
      done();
      if (code !== 0) { fs.rm(tmp, () => {}); if (!res.writableEnded && !res.destroyed) { res.writeHead(500); res.end('Conversion failed: ' + err.slice(0, 300)); } return; }
      await fsp.rename(tmp, out).catch(() => {});
      if (!res.destroyed) serveFile(req, res, out, { download: outName });
    });
  });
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

async function renderShared(req, res, session, m, format) {
  if (!HAS_FFMPEG) { res.writeHead(501); return res.end('ffmpeg is not installed on the server'); }
  if (activeConversions >= MAX_CONVERSIONS) { res.writeHead(503, { 'Retry-After': '10' }); return res.end('Server is busy converting other tracks; try again in a moment.'); }
  const ext = format === 'flac' ? 'flac' : 'wav';
  const outName = `${session}_shared-audio.${ext}`;
  const out = path.join(CACHE_DIR, outName);
  if (m.stoppedAt && fs.existsSync(out)) return serveFile(req, res, out, { download: outName });
  activeConversions++;
  const totalMs = (m.stoppedAt || Date.now()) - m.startedAt;
  const dir = path.join(REC_DIR, session);
  const segs = mediaSegments(m, totalMs).filter((s) => s.kind === 'mp3').map((s) => {
    const own = path.join(dir, 'media-' + s.src);
    return { ...s, file: fs.existsSync(own) ? own : path.join(MEDIA_DIR, s.src) };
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
      parts.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay=${Math.round(s.start)}|${Math.round(s.start)}[s${i}]`);
    });
    parts.push(segs.length > 1 ? `${segs.map((_, i) => `[s${i}]`).join('')}amix=inputs=${segs.length}:normalize=0:duration=longest[m]` : '[s0]anull[m]');
  }
  const cut = pauseCutFilter(m);
  parts.push(`[m]apad=whole_dur=${total},atrim=end=${total}${cut ? ',' + cut : ''}[out]`);
  const tmp = out + '.' + crypto.randomBytes(3).toString('hex') + '.part';
  args.push('-filter_complex', parts.join(';'), '-map', '[out]', '-ac', '2', '-ar', '48000',
    ...(ext === 'flac' ? ['-c:a', 'flac'] : ['-c:a', 'pcm_s16le']), '-y', '-f', ext, tmp);
  const ff = spawn('nice', ['-n', '5', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; ff.stderr.on('data', (d) => { err += d; });
  res.on('close', () => { if (ff.exitCode === null) ff.kill('SIGKILL'); });
  ff.on('close', async (code) => {
    activeConversions--;
    if (code !== 0) { fs.rm(tmp, () => {}); if (!res.writableEnded && !res.destroyed) { res.writeHead(500); res.end('Could not build the shared audio track: ' + err.slice(0, 300)); } return; }
    await fsp.rename(tmp, out).catch(() => {});
    if (!res.destroyed) serveFile(req, res, out, { download: outName });
  });
}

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

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    // --- public, no auth ---
    if (p === '/api/config') return json(res, 200, { roomName: ROOM_NAME, needsKey: !!ROOM_PASSWORD, maxPeers: MAX_PEERS, ffmpeg: HAS_FFMPEG });
    if (p === '/api/time') return json(res, 200, { t: Date.now() });
    if (req.method === 'GET' && (p === '/' || /^\/[\w.-]+\.(js|css|svg|png|ico|html)$/.test(p))) {
      const f = p === '/' ? 'index.html' : p.slice(1);
      return serveFile(req, res, path.join(PUBLIC_DIR, f));
    }

    if (!p.startsWith('/api/') && !p.startsWith('/media/') && !p.startsWith('/rec/')) { res.writeHead(404); return res.end('Not found'); }
    if (!authorized(req, url)) return json(res, 401, { error: 'wrong room password' });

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
      const peer = { id, name, res, joinedAt: Date.now(), mic: true, cam: true, admin: isAdmin(req, url), ip: clientIp(req) };
      const others = [...peers.values()].map((x) => ({ id: x.id, name: x.name, mic: x.mic, cam: x.cam }));
      peers.set(id, peer);
      send(peer, 'hello', { id, admin: peer.admin, peers: others, media: { ...media, position: currentPosition(), updatedAt: Date.now() }, rec, iceServers: iceServers(id), serverTime: Date.now() });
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
      const block = !!b.block && BAN_MINUTES > 0;
      if (block && target.ip && target.ip !== who.ip) bans.set(target.ip, Date.now() + BAN_MINUTES * 60000);
      send(target, 'kicked', { by: who.name, minutes: block ? BAN_MINUTES : 0 });
      peers.delete(target.id);
      broadcast('leave', { id: target.id, removedBy: who.name });
      setTimeout(() => { try { target.res.end(); } catch {} }, 200);
      console.log(`[kick] ${target.name} (${target.ip}) removed by ${who.name}${block ? ` and blocked ${BAN_MINUTES} min` : ''}`);
      return json(res, 200, { ok: true });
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
    if (p === '/api/rec/chunk' && req.method === 'POST') return handleChunk(req, res, url);
    if (p === '/api/rec/finish' && req.method === 'POST') {
      const session = url.searchParams.get('session'); const track = url.searchParams.get('track');
      if (!validSession(session) || !validTrack(track)) return json(res, 400, { error: 'bad params' });
      const w = trackWriters.get(`${session}/${track}`);
      if (w) await w.chain;
      await withManifest(session, (m) => { const t = m.tracks.find((x) => x.track === track); if (t) t.done = true; });
      trackWriters.delete(`${session}/${track}`);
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
      if (file === 'shared-audio') return renderShared(req, res, session, m, url.searchParams.get('format'));
      const t = m.tracks.find((x) => x.file === file);
      if (!t) { res.writeHead(404); return res.end('Not found'); }
      const format = url.searchParams.get('format') || 'original';
      if (format === 'wav' || format === 'flac') return convert(req, res, session, m, t, format, url.searchParams.get('clean'));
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
