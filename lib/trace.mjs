// Every stand-in writes its reasoning to one place: a local journal for the UI
// and the Pinecone "traces" namespace, which is the shared memory of the swarm.
import { appendFileSync, mkdirSync } from 'node:fs';
import { upsert } from './pc.mjs';

const STATE_DIR = process.env.STATE_DIR || '/srv/understudy/state';
export const TRACE_FILE = `${STATE_DIR}/trace.jsonl`;

try {
  mkdirSync(STATE_DIR, { recursive: true });
} catch {
  /* ignore */
}

export function trace(ev) {
  const row = { ts: new Date().toISOString(), ...ev };
  try {
    appendFileSync(TRACE_FILE, JSON.stringify(row) + '\n');
  } catch {
    /* ignore */
  }
  if (row.kind && row.kind !== 'heartbeat') {
    upsert('traces', [
      {
        id: `${row.runId || 'na'}-${row.duty || 'core'}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        text: `${row.duty || 'understudy'} ${row.kind}: ${row.msg || ''}`,
        metadata: { runId: row.runId || '', duty: row.duty || '', kind: row.kind, ts: row.ts },
      },
    ]).catch(() => {});
  }
  return row;
}
