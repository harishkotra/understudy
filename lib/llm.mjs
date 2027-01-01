// The drafting brain: any OpenAI-compatible endpoint behind a gateway connector.
// Nothing here knows a provider name beyond the connector it resolves, so the
// same code runs on Particle.ai, OpenAI, or anything that speaks /chat/completions.
import { listConnectors, baseUrl } from './gw.mjs';

const MODEL = process.env.LLM_MODEL || 'particle-1';
const PREFERRED = (process.env.LLM_PROVIDER || 'custom_api,particle,openai,parasail')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

let resolved = null;

async function pickConnector() {
  if (resolved) return resolved;
  const d = await listConnectors(true);
  const conns = d.connections || [];
  for (const name of PREFERRED) {
    const hit = conns.find((c) => c.provider === name);
    if (hit) {
      resolved = { conn: hit, provider: name };
      return resolved;
    }
  }
  return null;
}

function candidates(base) {
  const b = base.replace(/\/+$/, '');
  // The gateway base already carries the upstream prefix (Particle is
  // https://api.particle.ai/v1), so the bare /chat/completions is tried first.
  return [...new Set([`${b}/chat/completions`, `${b}/v1/chat/completions`, `${b}/openai/v1/chat/completions`])];
}

const cache = {};

async function attempt(url, system, user, temperature, maxTokens) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      temperature,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, text };
  let d = null;
  try {
    d = JSON.parse(text);
  } catch {
    return { ok: false, status: res.status, text: text.slice(0, 200) };
  }
  const choice = d.choices?.[0] || {};
  const content = choice.message?.content;
  return {
    ok: typeof content === 'string' && content.trim().length > 0,
    status: res.status,
    content: typeof content === 'string' ? content.trim() : '',
    finish: choice.finish_reason,
    reasoning: Boolean(choice.message?.reasoning_content),
    truncated: d.usage?.completion_tokens_details?.reasoning_tokens > 0,
  };
}

export async function complete(system, user, { temperature = 0.6, maxTokens = 4000 } = {}) {
  const picked = await pickConnector();
  if (!picked) {
    throw new Error(
      'no chat connector is available: add a Custom API connector (base URL https://api.particle.ai/v1, key from Particle)',
    );
  }
  const base = process.env.LLM_BASE || baseUrl(picked.conn);
  const order = cache[picked.provider] ? [cache[picked.provider], ...candidates(base)] : candidates(base);
  const tried = [];
  let budget = maxTokens;

  for (const url of [...new Set(order)]) {
    // A reasoning model spends the same max_tokens on thinking before it writes.
    // If the reply came back empty with finish_reason length, buy more room and retry once.
    for (let pass = 0; pass < 2; pass += 1) {
      const r = await attempt(url, system, user, temperature, budget);
      tried.push(`${r.status} ${url.replace(/^.*\/gateway\//, '/gateway/')}${r.ok ? '' : ` ${(r.text || '').slice(0, 80).replace(/\s+/g, ' ')}`}`);
      if (r.ok) {
        cache[picked.provider] = url;
        return r.content;
      }
      if (r.status === 400 && /model/i.test(r.text || '')) {
        throw new Error(`llm rejected model "${MODEL}": ${(r.text || '').slice(0, 240)}`);
      }
      const starving = r.status === 200 && !r.content && (r.finish === 'length' || r.reasoning || r.truncated);
      if (starving && pass === 0) {
        budget = Math.min(budget * 3, 16000);
        continue;
      }
      if (r.status === 200) {
        throw new Error(`llm returned no text at ${url} (finish_reason ${r.finish || 'unknown'}, reasoning ${r.reasoning})`);
      }
      break;
    }
  }
  throw new Error(`llm failed | attempts: ${tried.join(' ;; ')}`);
}

export async function llmStatus() {
  const picked = await pickConnector();
  const conns = (await listConnectors()).connections || [];
  return {
    ready: Boolean(picked),
    provider: picked?.provider || null,
    model: MODEL,
    path: picked ? cache[picked.provider] || null : null,
    chat_connectors: conns.map((c) => c.provider).filter((p) => /custom|particle|openai|parasail|anthropic|groq|llama/.test(p)),
  };
}
