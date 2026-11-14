#!/usr/bin/env node
// AIRemote — drive local Claude Code sessions from your phone.
// Zero dependencies. Reads transcripts from ~/.claude/projects and runs `claude -p` to send prompts.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseChunk, extractMeta } from './lib/transcript.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const CLAUDE_HOME = process.env.CLAUDE_HOME || path.join(os.homedir(), '.claude');
const PROJECTS = path.join(CLAUDE_HOME, 'projects');
const MODES = new Set(['plan', 'acceptEdits', 'auto', 'bypassPermissions']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---------- auth ----------
function loadToken() {
  if (process.env.AIREMOTE_TOKEN) return process.env.AIREMOTE_TOKEN;
  const f = path.join(ROOT, '.token');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch { /* create */ }
  const t = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(f, t + '\n', { mode: 0o600 });
  return t;
}
const TOKEN = loadToken();
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
const tokenOk = (s) => !!s && crypto.timingSafeEqual(digest(s), digest(TOKEN));

function cookieToken(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)airemote=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}
function isAuthed(req) {
  const bearer = (req.headers.authorization || '').match(/^Bearer (.+)$/)?.[1];
  return tokenOk(bearer) || tokenOk(cookieToken(req));
}

// ---------- session discovery ----------
const fileCache = new Map(); // id -> path
const metaCache = new Map(); // id -> { mtime, meta }

async function findFile(id) {
  const cached = fileCache.get(id);
  if (cached && fs.existsSync(cached)) return cached;
  let dirs = [];
  try { dirs = await fsp.readdir(PROJECTS, { withFileTypes: true }); } catch { return null; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const p = path.join(PROJECTS, d.name, `${id}.jsonl`);
    if (fs.existsSync(p)) { fileCache.set(id, p); return p; }
  }
  return null;
}

async function listFiles() {
  const out = [];
  let dirs = [];
  try { dirs = await fsp.readdir(PROJECTS, { withFileTypes: true }); } catch { return out; }
  await Promise.all(dirs.filter((d) => d.isDirectory()).map(async (d) => {
    const dir = path.join(PROJECTS, d.name);
    let names = [];
    try { names = await fsp.readdir(dir); } catch { return; }
    for (const n of names) {
      if (!n.endsWith('.jsonl') || !UUID.test(n.slice(0, -6))) continue;
      const file = path.join(dir, n);
      try {
        const st = await fsp.stat(file);
        out.push({ id: n.slice(0, -6), file, mtime: st.mtimeMs, size: st.size });
      } catch { /* vanished */ }
    }
  }));
  return out.sort((a, b) => b.mtime - a.mtime);
}

async function readMeta(s) {
  const c = metaCache.get(s.id);
  if (c && c.mtime === s.mtime) return c.meta;
  const CH = 64 * 1024;
  const fh = await fsp.open(s.file, 'r');
  try {
    const headLen = Math.min(CH, s.size);
    const head = Buffer.alloc(headLen);
    await fh.read(head, 0, headLen, 0);
    let tail = '';
    if (s.size > CH) {
      const tb = Buffer.alloc(CH);
      await fh.read(tb, 0, CH, s.size - CH);
      tail = tb.toString('utf8');
      tail = tail.slice(tail.indexOf('\n') + 1); // drop partial first line
    }
    const meta = extractMeta(head.toString('utf8'), tail || head.toString('utf8'));
    metaCache.set(s.id, { mtime: s.mtime, meta });
    return meta;
  } finally { await fh.close(); }
}

// ---------- claude process runs ----------
const runs = new Map(); // sessionId -> { child, startedAt }
const bus = new EventEmitter();
bus.setMaxListeners(0);

function startRun({ id, cwd, text, mode, resumeId, fork }) {
  const args = ['-p', '--output-format', 'json', '--permission-mode', mode, '--permission-prompts', 'none'];
  if (!resumeId) args.push('--session-id', id);
  else if (fork) args.push('--resume', resumeId, '--fork-session', '--session-id', id);
  else args.push('--resume', resumeId);

  const child = spawn(CLAUDE_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
  runs.set(id, { child, startedAt: Date.now() });
  bus.emit('status', { id, running: true });

  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; if (out.length > 4e6) out = out.slice(-2e6); });
  child.stderr.on('data', (d) => { err += d; if (err.length > 1e5) err = err.slice(-5e4); });
  child.stdin.on('error', () => {});
  child.stdin.end(text); // prompt via stdin: no arg-length / leading-dash issues

  let finished = false;
  const finish = (error, extra = {}) => {
    if (finished) return;
    finished = true;
    runs.delete(id);
    bus.emit('status', { id, running: false, error: error || null, ...extra });
  };
  child.on('error', (e) => finish(`Failed to start "${CLAUDE_BIN}": ${e.message}`));
  child.on('close', (code, signal) => {
    let result = null;
    try { result = JSON.parse(out.trim().split('\n').pop()); } catch { /* not json */ }
    if (signal) return finish('Stopped', { stopped: true });
    if (result?.is_error) return finish(String(result.result || 'Claude reported an error'));
    if (code !== 0) return finish((err.trim() || out.trim() || `claude exited with code ${code}`).slice(-600));
    finish(null, { cost: result?.total_cost_usd, turns: result?.num_turns });
  });
}

function stopRun(id) {
  const r = runs.get(id);
  if (!r) return false;
  r.child.kill('SIGINT');
  setTimeout(() => { if (runs.get(id) === r) r.child.kill('SIGTERM'); }, 4000).unref();
  return true;
}

// ---------- http helpers ----------
const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body);
};
async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1e6) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
const httpErr = (status, message) => Object.assign(new Error(message), { status });

async function sessionCwd(id) {
  const file = await findFile(id);
  if (!file) throw httpErr(404, 'Session not found');
  const st = await fsp.stat(file);
  const meta = await readMeta({ id, file, mtime: st.mtimeMs, size: st.size });
  if (!meta.cwd) throw httpErr(422, 'Could not determine session working directory');
  return meta.cwd;
}
async function checkDir(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw httpErr(400, 'cwd must be an absolute path');
  let st; try { st = await fsp.stat(dir); } catch { throw httpErr(400, `Directory not found: ${dir}`); }
  if (!st.isDirectory()) throw httpErr(400, `Not a directory: ${dir}`);
  return dir;
}
function parseSend(body) {
  const text = typeof body.text === 'string' ? body.text : '';
  if (!text.trim()) throw httpErr(400, 'Empty message');
  if (text.length > 100_000) throw httpErr(413, 'Message too long');
  const mode = MODES.has(body.mode) ? body.mode : 'acceptEdits';
  return { text, mode };
}

// ---------- routes ----------
async function handleApi(req, res, url) {
  const { pathname } = url;

  if (req.method === 'POST') {
    // CSRF belt-and-braces on top of SameSite=Strict cookie
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) throw httpErr(403, 'Bad origin');
    if (!/^application\/json/.test(req.headers['content-type'] || '')) throw httpErr(415, 'Use application/json');
  }

  if (req.method === 'GET' && pathname === '/api/sessions') {
    const limit = Math.min(Number(url.searchParams.get('limit')) || 80, 300);
    const files = (await listFiles()).slice(0, limit);
    const now = Date.now();
    const sessions = await Promise.all(files.map(async (s) => {
      let meta = {};
      try { meta = await readMeta(s); } catch { /* unreadable */ }
      return {
        id: s.id, title: meta.title || '(untitled)', cwd: meta.cwd || '', mtime: s.mtime,
        running: runs.has(s.id), live: now - s.mtime < 15_000,
      };
    }));
    for (const id of runs.keys()) { // brand-new sessions whose file isn't written yet
      if (!sessions.some((x) => x.id === id)) sessions.unshift({ id, title: '(starting…)', cwd: '', mtime: now, running: true, live: true });
    }
    return json(res, 200, { sessions });
  }

  let m;
  if (req.method === 'GET' && (m = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/))) {
    const id = m[1];
    if (!UUID.test(id)) throw httpErr(400, 'Bad session id');
    const file = await findFile(id);
    if (!file) return runs.has(id) ? json(res, 200, { messages: [], offset: 0, running: true }) : json(res, 404, { error: 'Session not found' });
    const buf = await fsp.readFile(file);
    const end = buf.lastIndexOf(10) + 1;
    const all = parseChunk(buf.subarray(0, end).toString('utf8'));
    const tail = Math.min(Number(url.searchParams.get('tail')) || 300, 2000);
    return json(res, 200, { messages: all.slice(-tail), total: all.length, offset: end, running: runs.has(id) });
  }

  if (req.method === 'GET' && (m = pathname.match(/^\/api\/sessions\/([^/]+)\/stream$/))) {
    const id = m[1];
    if (!UUID.test(id)) throw httpErr(400, 'Bad session id');
    return stream(req, res, url, id);
  }

  if (req.method === 'POST' && (m = pathname.match(/^\/api\/sessions\/([^/]+)\/send$/))) {
    const id = m[1];
    if (!UUID.test(id)) throw httpErr(400, 'Bad session id');
    const body = await readJson(req);
    const { text, mode } = parseSend(body);
    if (runs.has(id)) throw httpErr(409, 'Claude is already working on this session');
    const cwd = await checkDir(await sessionCwd(id));
    const fork = !!body.fork;
    const runId = fork ? crypto.randomUUID() : id;
    startRun({ id: runId, cwd, text, mode, resumeId: id, fork });
    return json(res, 202, { id: runId });
  }

  if (req.method === 'POST' && (m = pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/))) {
    if (!UUID.test(m[1])) throw httpErr(400, 'Bad session id');
    return json(res, 200, { stopped: stopRun(m[1]) });
  }

  if (req.method === 'POST' && pathname === '/api/sessions') {
    const body = await readJson(req);
    const { text, mode } = parseSend(body);
    const cwd = await checkDir(body.cwd);
    const id = crypto.randomUUID();
    startRun({ id, cwd, text, mode });
    return json(res, 202, { id });
  }

  throw httpErr(404, 'Not found');
}

function stream(req, res, url, id) {
  res.writeHead(200, {
    'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (event, data, evId) => res.write(`${evId != null ? `id: ${evId}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  let pos = Number(req.headers['last-event-id'] ?? url.searchParams.get('from') ?? 0) || 0;
  let file = null, busy = false;

  send('status', { running: runs.has(id) });
  const onStatus = (s) => { if (s.id === id) send('status', s); };
  bus.on('status', onStatus);

  const tick = async () => {
    if (busy) return; busy = true;
    try {
      file ||= await findFile(id);
      if (!file) return;
      const st = await fsp.stat(file);
      if (st.size < pos) pos = 0;
      if (st.size === pos) return;
      const fh = await fsp.open(file, 'r');
      try {
        const buf = Buffer.alloc(st.size - pos);
        await fh.read(buf, 0, buf.length, pos);
        const end = buf.lastIndexOf(10) + 1; // only complete lines
        if (!end) return;
        pos += end;
        const messages = parseChunk(buf.subarray(0, end).toString('utf8'));
        send('messages', { messages }, pos);
      } finally { await fh.close(); }
    } catch { /* retry next tick */ } finally { busy = false; }
  };
  const poll = setInterval(tick, 700);
  const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
  req.on('close', () => { clearInterval(poll); clearInterval(ping); bus.off('status', onStatus); });
}

const INDEX = path.join(ROOT, 'public', 'index.html');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    // One-time login link: /?token=... sets a cookie, then redirects to a clean URL
    const qt = url.searchParams.get('token');
    if (qt) {
      if (!tokenOk(qt)) { res.writeHead(401, { 'content-type': 'text/plain' }); return res.end('Invalid token'); }
      res.writeHead(302, {
        'set-cookie': `airemote=${encodeURIComponent(qt)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
        location: '/',
      });
      return res.end();
    }
    if (!isAuthed(req)) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      return res.end('Unauthorized. Open the full URL (with ?token=…) printed by the server.');
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return fs.createReadStream(INDEX).pipe(res);
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (res.headersSent) return res.end();
    json(res, e.status || 500, { error: e.message || 'Server error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\nAIRemote listening on ${HOST}:${PORT}  (sessions: ${PROJECTS})\n`);
  const nets = Object.values(os.networkInterfaces()).flat().filter((n) => n && n.family === 'IPv4' && !n.internal);
  const hosts = HOST === '0.0.0.0' ? nets.map((n) => n.address) : [HOST];
  for (const h of hosts) {
    const link = `http://${h}:${PORT}/?token=${TOKEN}`;
    console.log(`  ${h.startsWith('100.') ? '[tailscale] ' : ''}${link}`);
  }
  const first = hosts[0] && `http://${hosts[0]}:${PORT}/?token=${TOKEN}`;
  if (first && spawnSync('which', ['qrencode']).status === 0) {
    console.log('');
    spawnSync('qrencode', ['-t', 'ANSIUTF8', first], { stdio: 'inherit' });
  }
  console.log('\nAnyone with this link can run Claude on this machine. Keep it private; prefer Tailscale/VPN over open Wi-Fi.\n');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { for (const r of runs.values()) r.child.kill('SIGTERM'); process.exit(0); });
}
