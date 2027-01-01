import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as gw from './lib/gw.mjs';
import * as pc from './lib/pc.mjs';
import * as dg from './lib/dg.mjs';
import { llmStatus } from './lib/llm.mjs';
import { ensurePath, uploadText, folderUrl, listItems } from './lib/box.mjs';
import { TRACE_FILE } from './lib/trace.mjs';

const PORT = Number(process.env.PORT || 8080);
const ROOT = path.dirname(new URL(import.meta.url).pathname);
const STATE_DIR = process.env.STATE_DIR || '/srv/understudy/state';

const STANDINS = [
  { duty: 'reconcile', layer: 'The Ledger', port: Number(process.env.PORT_RECONCILE || 8081), promise: 'keeps the money straight' },
  { duty: 'claims', layer: 'The Claim', port: Number(process.env.PORT_CLAIMS || 8082), promise: 'keeps the claim moving' },
  { duty: 'family', layer: 'The Handover', port: Number(process.env.PORT_FAMILY || 8083), promise: 'tells the people who need to know' },
];

async function jget(url, ms = 4000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function traceTail(n = 80) {
  try {
    const raw = await readFile(TRACE_FILE, 'utf8');
    const rows = raw.trim().split('\n').slice(-n).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    });
    return rows.filter(Boolean).reverse();
  } catch {
    return [];
  }
}

async function standinStates() {
  return Promise.all(
    STANDINS.map(async (s) => {
      const st = await jget(`http://127.0.0.1:${s.port}/status`, 2500);
      return { ...s, ...(st || { status: 'asleep', reachable: false }), reachable: Boolean(st) };
    }),
  );
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.mp3': 'audio/mpeg', '.svg': 'image/svg+xml' };

async function serveStatic(res, rel) {
  const file = path.join(ROOT, 'public', rel === '/' ? 'index.html' : rel);
  if (!file.startsWith(path.join(ROOT, 'public'))) {
    res.writeHead(403).end('no');
    return;
  }
  try {
    const buf = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  } catch {
    res.writeHead(404).end('not found');
  }
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function state() {
  const [connectors, standins, trace] = await Promise.all([gw.status(), standinStates(), traceTail(60)]);
  let briefcase = null;
  if (connectors.box) {
    try {
      const id = await ensurePath('0', ['The Briefcase']);
      const items = await listItems(id);
      briefcase = { id, url: folderUrl(id), entries: items.map((i) => ({ name: i.name, type: i.type, id: i.id })) };
    } catch (err) {
      briefcase = { error: String(err.message || err).slice(0, 200) };
    }
  }
  return { now: new Date().toISOString(), connectors, standins, trace, briefcase };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p === '/api/state') return json(res, 200, await state());

  if (p === '/api/diag') {
    const [connectors, pinecone, llm] = await Promise.all([gw.status(), pc.probe(), llmStatus()]);
    return json(res, 200, { connectors, pinecone, llm });
  }

  if (p === '/api/handover' && req.method === 'POST') {
    const runId = `run-${Date.now().toString(36)}`;
    const live = await standinStates();
    const fired = [];
    for (const s of live) {
      if (!s.reachable) continue;
      try {
        const r = await fetch(`http://127.0.0.1:${s.port}/duty`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runId }),
        });
        fired.push({ duty: s.duty, status: r.status });
      } catch (err) {
        fired.push({ duty: s.duty, status: 0, error: String(err.message || err) });
      }
    }
    return json(res, 202, { runId, fired });
  }

  if (p === '/api/handover/audio') {
    try {
      const file = path.join(STATE_DIR, 'handover.mp3');
      if (!url.searchParams.get('fresh') && existsSync(file)) {
        const buf = await readFile(file);
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': buf.length });
        return res.end(buf);
      }
      const st = await standinStates();
      const parts = STANDINS.map((s) => {
        const live = st.find((x) => x.duty === s.duty);
        const art = live?.artifacts?.[0];
        if (!art) return null;
        return `${s.layer}. ${s.promise}. ${art.preview.split('\n').slice(0, 3).join(' ')}`;
      }).filter(Boolean);
      if (!parts.length) return json(res, 409, { error: 'nothing written yet, run the handover first' });
      const script = `You are gone. The understudy stood in. ${parts.join(' ')} Everything is filed in the briefcase. Nothing was sent without you.`;
      const audio = await dg.speak(script);
      await mkdir(STATE_DIR, { recursive: true });
      await writeFile(file, audio);
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': audio.length });
      return res.end(audio);
    } catch (err) {
      return json(res, 500, { error: String(err.message || err) });
    }
  }

  if (p === '/api/seed' && req.method === 'POST') {
    try {
      const seedDir = path.join(ROOT, 'seed');
      const files = existsSync(seedDir) ? (await import('node:fs')).readdirSync(seedDir) : [];
      let count = 0;
      for (const f of files) {
        if (!f.endsWith('.txt')) continue;
        const [duty, ...rest] = f.replace(/\.txt$/, '').split('--');
        const name = rest.join('--') + '.txt';
        const text = await readFile(path.join(seedDir, f), 'utf8');
        const folder = await ensurePath('0', ['The Briefcase', duty]);
        await uploadText(folder, name, text);
        count += 1;
      }
      return json(res, 200, { uploaded: count });
    } catch (err) {
      return json(res, 500, { error: String(err.message || err) });
    }
  }

  if (p.startsWith('/api/')) return json(res, 404, { error: 'no such endpoint' });
  return serveStatic(res, p);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`understudy orchestrator on ${PORT}`);
});
