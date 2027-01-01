import http from 'node:http';
import { ensurePath, listItems, readText, uploadText, uploadBytes } from './lib/box.mjs';
import * as pc from './lib/pc.mjs';
import { complete } from './lib/llm.mjs';
import { speak } from './lib/dg.mjs';
import { trace } from './lib/trace.mjs';

const DUTY = process.env.DUTY || 'reconcile';
const PORT = Number(process.env.PORT || 8081);

const DUTIES = {
  reconcile: {
    layer: 'The Ledger',
    promise: 'Keep the money straight while you are unreachable.',
    ask: 'List what is due, what is late, and what can wait, with the exact payment amounts.',
    letter: 'payment plan and a short note to each provider asking for a 14 day extension',
  },
  claims: {
    layer: 'The Claim',
    promise: 'Keep the insurance claim moving while you are laid up.',
    ask: 'State the ground for the appeal, the clause that supports it, and the deadline that cannot slip.',
    letter: 'formal appeal letter, citing the policy clause and the enclosed evidence',
  },
  family: {
    layer: 'The Handover',
    promise: 'Tell the people who need to know, in the order they need to know it.',
    ask: 'Write the three sentences each person actually needs, no medical detail unless asked.',
    letter: 'handover brief for the family, one short section per person',
  },
};

let state = { duty: DUTY, status: 'idle', lastRun: null, runId: null, startedAt: null, finishedAt: null, artifacts: [], error: null };

function log(kind, msg, runId) {
  return trace({ duty: DUTY, runId, kind, msg });
}

async function runOnce(runId) {
  state = { ...state, status: 'working', runId, startedAt: new Date().toISOString(), artifacts: [], error: null };
  const d = DUTIES[DUTY] || DUTIES.reconcile;
  try {
    log('start', `${DUTY} woke up for run ${runId}`, runId);

    const folderId = await ensurePath('0', ['The Briefcase', DUTY]);
    log('box', `briefcase opened: The Briefcase/${DUTY}`, runId);

    const items = await listItems(folderId);
    const files = items.filter((i) => i.type === 'file');
    const corpus = [];
    for (const f of files.slice(0, 8)) {
      const text = await readText(f.id);
      if (text) corpus.push({ name: f.name, text: text.slice(0, 6000) });
    }
    log('box', `read ${corpus.length} document(s): ${corpus.map((c) => c.name).join(', ') || 'none yet'}`, runId);

    const idx = await pc.ensureIndex();
    if (!idx.ok) log('memory', `index not ready: ${idx.stage || ''} ${idx.error || ''}`.slice(0, 200), runId);

    if (corpus.length) {
      const up = await pc.upsert(
        `duty-${DUTY}`,
        corpus.map((c) => ({
          id: `${DUTY}-${c.name}`.replace(/[^a-zA-Z0-9_-]/g, '_'),
          text: `${c.name}\n${c.text}`,
          metadata: { duty: DUTY, doc: c.name },
        })),
      );
      log(
        'memory',
        up.ok
          ? `indexed ${up.count} document(s) into Pinecone duty-${DUTY}`
          : `memory write skipped: ${(up.error || '').slice(0, 120)}`,
        runId,
      );
    }

    let recalled = [];
    const q = await pc.search(`duty-${DUTY}`, d.ask, 5);
    if (q.ok) {
      recalled = (q.matches || []).filter((m) => (m._score || 0) > 0.05);
      log('memory', `recalled ${recalled.length} prior note(s) (${q.hybrid ? 'hybrid' : 'text'}) from Pinecone`, runId);
    } else {
      log('memory', `recall failed: ${(q.error || '').slice(0, 120)}`, runId);
    }

    const evidence = [
      ...corpus.map((c) => `### ${c.name}\n${c.text.slice(0, 2500)}`),
      ...recalled.map((m) => `### recalled from memory\n${m.body || ''}`),
    ].join('\n\n');

    if (!evidence.trim()) {
      log('skip', 'briefcase is empty, nothing to stand in for yet', runId);
      state = { ...state, status: 'idle-empty', finishedAt: new Date().toISOString() };
      return;
    }

    const body = await complete(
      `You are the ${DUTY} understudy for a person who is unreachable. You write ${d.letter}. Plain prose, British spelling, no dashes, no bullet lists, no preamble. You may only use facts present in the evidence. If a fact is missing, write [confirm] rather than inventing it. Under 220 words.`,
      `Promise you are keeping: ${d.promise}\n\nWhat you must decide: ${d.ask}\n\nEvidence from the briefcase:\n\n${evidence.slice(0, 14000)}`,
    );
    log('draft', `drafted ${body.length} characters`, runId);

    const filename = `${runId}-${DUTY}.md`;
    const draftsId = await ensurePath('0', ['The Briefcase', DUTY, 'Drafts']);
    const up = await uploadText(draftsId, filename, `# ${d.layer}\n\nRun ${runId} ${new Date().toISOString()}\n\n${body}\n`);
    state.artifacts.push({ name: filename, boxId: up?.id || null, preview: body.slice(0, 400) });
    log('box', `filed ${filename} in The Briefcase/${DUTY}/Drafts`, runId);

    // The same handover, spoken. A voice note is what you can listen to from a hospital bed.
    try {
      const spoken = await complete(
        'Turn this into a spoken handover of at most 60 words. Second person, calm, no lists, no dashes, no stage directions, no bracketed placeholders: if a fact is unknown, leave it out. Only facts from the text.',
        body.slice(0, 3000),
        { maxTokens: 2500 },
      );
      const audio = await speak(spoken);
      const audioName = `${runId}-${DUTY}.mp3`;
      const filed = await uploadBytes(draftsId, audioName, audio, 'audio/mpeg');
      state.artifacts.push({ name: audioName, boxId: filed?.id || null, preview: spoken });
      log('voice', `spoken handover filed: ${audioName} (${audio.length} bytes)`, runId);
    } catch (err) {
      log('voice', `voice note skipped: ${String(err.message || err).slice(0, 160)}`, runId);
    }

    state = { ...state, status: 'done', finishedAt: new Date().toISOString() };
    log('done', `${d.layer} complete`, runId);
  } catch (err) {
    state = { ...state, status: 'failed', error: String(err.message || err), finishedAt: new Date().toISOString() };
    log('error', String(err.message || err).slice(0, 400), runId);
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (url.pathname === '/health') return json(200, { ok: true, duty: DUTY });
  if (url.pathname === '/llm') {
    import('./lib/gw.mjs').then(async (g) => {
      const c = ((await g.listConnectors(true)).connections || []).find((x) => x.provider === 'custom_api');
      const base = c ? g.baseUrl(c).replace(/\/+$/, '') : '';
      const out = { base, tries: [] };
      for (const p of ['/chat/completions', '/v1/chat/completions']) {
        const r = await fetch(base + p, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ model: 'particle-1', max_tokens: 24, messages: [{ role: 'user', content: 'hi' }] }),
        }).catch((e) => ({ status: -1, text: () => String(e.message) }));
        const t = await r.text();
        out.tries.push([p, r.status, t.slice(0, 90)]);
      }
      json(200, out);
    });
    return undefined;
  }
  if (url.pathname === '/llmfull') {
    import('./lib/llm.mjs')
      .then((l) => l.complete('You are terse.', 'Say hello in three words.', { maxTokens: 40 }))
      .then((out) => json(200, { ok: true, out: out.slice(0, 120) }))
      .catch((e) => json(500, { ok: false, err: String(e.message).slice(0, 300) }));
    return undefined;
  }
  if (url.pathname === '/status') return json(200, state);
  if (url.pathname === '/duty' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let runId = `run-${Date.now()}`;
      try {
        runId = JSON.parse(raw || '{}').runId || runId;
      } catch {
        /* keep default */
      }
      if (state.status === 'working') return json(409, { ok: false, state });
      runOnce(runId);
      return json(202, { ok: true, runId });
    });
    return undefined;
  }
  return json(404, { ok: false });
});

server.listen(PORT, '0.0.0.0', () => {
  trace({ duty: DUTY, kind: 'boot', msg: `${DUTY} stand-in listening on ${PORT}` });
});
