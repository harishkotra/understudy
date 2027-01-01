// Pinecone: the understudy's memory. A document index with BM25 full text
// plus Pinecone's hosted embeddings, so the agent writes and reads plain text
// and Pinecone does the vector work. Hybrid = text + embed scored together.
import { gw } from './gw.mjs';

const INDEX = process.env.PINECONE_INDEX || 'briefcase';
const VERSION = '2026-10';

const pc = (path, init = {}) =>
  gw('pinecone', path, { ...init, headers: { 'x-pinecone-api-version': VERSION, ...(init.headers || {}) } });

const SCHEMA = {
  deployment: { deployment_type: 'managed', cloud: 'aws', region: 'us-east-1' },
  schema: {
    fields: {
      body: { type: 'string', full_text_search: {}, embed: { model: 'llama-text-embed-v2' } },
    },
  },
};

let readyCache = null;

export async function ensureIndex() {
  if (readyCache) return readyCache;
  const list = await pc('/indexes');
  if (!list.ok) return { ok: false, stage: 'list', status: list.status, error: list.text.slice(0, 300) };

  const names = (list.body?.indexes || []).map((i) => i.name);
  const fresh = !names.includes(INDEX);
  if (fresh) {
    const created = await pc('/indexes', { method: 'POST', body: { name: INDEX, ...SCHEMA } });
    if (!created.ok && created.status !== 409) {
      return { ok: false, stage: 'create', status: created.status, error: created.text.slice(0, 400) };
    }
  }

  for (let i = 0; i < 20; i += 1) {
    const d = await pc(`/indexes/${INDEX}`);
    if (d.ok && d.body?.status?.ready) {
      readyCache = { ok: true, host: d.body.host, fresh };
      return readyCache;
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  return { ok: false, stage: 'wait-ready' };
}

export async function upsert(namespace, docs) {
  if (!docs.length) return { ok: true, count: 0 };
  const body = {
    documents: docs.map((d) => ({ _id: d.id, body: String(d.text).slice(0, 8000), ...(d.metadata || {}) })),
  };
  const r = await pc(`/indexes/${INDEX}/namespaces/${encodeURIComponent(namespace)}/documents/upsert`, {
    method: 'POST',
    body,
  });
  if (!r.ok) return { ok: false, stage: 'upsert', status: r.status, error: r.text.slice(0, 300) };
  return { ok: true, count: r.body?.upserted_count ?? docs.length, tokens: r.body?.usage?.embed_total_tokens };
}

export async function search(namespace, query, topK = 5) {
  const ns = encodeURIComponent(namespace);
  const url = `/indexes/${INDEX}/namespaces/${ns}/documents/search`;
  const score = (type) =>
    pc(url, {
      method: 'POST',
      body: {
        score_by: [{ fields: ['body'], query, type }],
        top_k: topK,
        include_fields: ['body', 'doc', 'duty'],
      },
    });

  const [text, embed] = await Promise.all([score('text'), score('embed')]);
  const lex = text.ok ? text.body?.matches || [] : [];
  const sem = embed.ok ? embed.body?.matches || [] : [];
  if (!lex.length && !sem.length) {
    return { ok: false, status: text.status || embed.status, error: (text.text || embed.text || '').slice(0, 300) };
  }

  // Reciprocal rank fusion: keyword hits and semantic hits are ranked separately,
  // then merged. This is the hybrid search the briefcase recall depends on.
  const fused = new Map();
  const add = (rows, weight) => {
    rows.forEach((m, i) => {
      const k = m._id;
      const prev = fused.get(k) || { ...m, _score: 0, _lex: 0, _sem: 0 };
      const gain = weight / (60 + i + 1);
      prev._score += gain;
      if (weight === 1) prev._lex += gain;
      else prev._sem += gain;
      fused.set(k, prev);
    });
  };
  add(lex, 1);
  add(sem, 1);

  const matches = [...fused.values()].sort((a, b) => b._score - a._score).slice(0, topK);
  return { ok: true, hybrid: lex.length > 0 && sem.length > 0, lex: lex.length, sem: sem.length, matches };
}

export async function probe() {
  const out = {};
  const list = await pc('/indexes');
  out.control = { ok: list.ok, status: list.status, indexes: (list.body?.indexes || []).map((i) => i.name) };
  const idx = await ensureIndex();
  out.index = idx;
  if (idx.ok) {
    const s = await search('duty-reconcile', 'electricity bill due date', 2);
    out.search = { ok: s.ok, hybrid: s.hybrid, lex: s.lex, sem: s.sem, hits: (s.matches || []).length, error: s.error };
  }
  return out;
}
