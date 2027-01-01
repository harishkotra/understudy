// Gateway client. Every provider credential lives in the Sprites gateway,
// never on this Sprite. We only ever hold a gateway_base_url.
import { execFile } from 'node:child_process';

let cache = { at: 0, data: null };

export async function listConnectors(force = false) {
  if (!force && cache.data && Date.now() - cache.at < 30_000) return cache.data;
  try {
    const r = await fetch('http://sprite.internal/v1/gateway/list', {
      headers: { accept: 'application/json' },
    });
    if (r.ok) {
      const d = await r.json();
      cache = { at: Date.now(), data: d };
      return d;
    }
  } catch {
    /* fall through to CLI */
  }
  const out = await new Promise((resolve) => {
    execFile('sprite-env', ['connectors', 'list'], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? '' : stdout);
    });
  });
  try {
    const d = JSON.parse(out);
    cache = { at: Date.now(), data: d };
    return d;
  } catch {
    return { connections: [], available: [], restricted: [] };
  }
}

export async function connection(provider) {
  const d = await listConnectors();
  return (d.connections || []).find((c) => c.provider === provider) || null;
}

export function baseUrl(conn) {
  return String(conn.gateway_base_url || '').replace(/\/+$/, '');
}

/** Call a provider through its gateway. No Authorization header: the gateway adds it. */
export async function gw(provider, path, init = {}) {
  const conn = await connection(provider);
  if (!conn) {
    return { ok: false, status: 0, body: null, text: `connector "${provider}" is not connected` };
  }
  const url = baseUrl(conn) + (path.startsWith('/') ? path : '/' + path);
  const headers = { ...(init.headers || {}) };
  let body = init.body;
  if (body && typeof body !== 'string' && !(body instanceof FormData) && !(body instanceof Uint8Array)) {
    body = JSON.stringify(body);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
  }
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, { ...init, headers, body });
  } catch (err) {
    return { ok: false, status: 0, body: null, text: String(err.message || err), url };
  }
  const ms = Date.now() - started;
  const ct = res.headers.get('content-type') || '';
  let parsed = null;
  let text = '';
  if (ct.includes('json')) {
    text = await res.text();
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  } else if (ct.startsWith('text/') || ct.includes('xml')) {
    text = await res.text();
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    parsed = buf;
    text = `<${buf.length} bytes ${ct}>`;
  }
  return {
    ok: res.ok,
    status: res.status,
    body: parsed,
    text: typeof parsed === 'object' && parsed && !Buffer.isBuffer(parsed) ? text : text,
    ms,
    url,
    requestId: res.headers.get('x-sprites-request-id'),
  };
}

export async function status() {
  const d = await listConnectors(true);
  const connected = new Set((d.connections || []).map((c) => c.provider));
  const out = {};
  for (const p of ['box', 'pinecone', 'deepgram', 'openai', 'parasail', 'custom_api']) out[p] = connected.has(p);
  out.llm = out.custom_api || out.openai || out.parasail;
  return out;
}
