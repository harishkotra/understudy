# UNDERSTUDY

A personal agent that stands in for you while you are unreachable.

You drop the documents that run your life into a Box folder called **The Briefcase**. When you go dark, the understudy splits that briefcase into **stand-ins**, one per duty. Each stand-in is its own process on the same Sprite. It wakes, reads only the documents filed for its duty, recalls what it already learned from shared memory, writes the thing you would have written, and files it back in Box. Nothing is sent to anyone.

**Live demo:** https://understudy-caprb.sprites.app

## Why it exists

The week you are in a hospital bed is the week the electricity bill, the home loan EMI, the insurance appeal deadline and the message to your family all land at once. The documents exist. The decisions are usually mechanical. What is missing is you, awake, with the folder open.

Understudy is the version of you that keeps the folder open.

## The three stand-ins

| Duty | Layer | Promise |
|---|---|---|
| `reconcile` | The Ledger | keeps the money straight |
| `claims` | The Claim | keeps the claim moving |
| `family` | The Handover | tells the people who need to know |

Each produces, per run:

- a draft `.md` filed into `The Briefcase/<duty>/Drafts/`
- a spoken handover `.mp3` (the thing you can listen to from a hospital bed) filed next to it

## How it is built

- **Runs on a Fly.io Sprite.** Four long-lived services on ports 8080 to 8083:
  `http` (orchestrator and dashboard), `ledger` (8081), `claim` (8082), `handover` (8083).
  Every service is a `node` process with `restart: always`.
- **Box** is the briefcase. Documents are read with `GET /2.0/files/<id>/content` and written with the upload endpoint. Drafts and voice notes live next to the source documents so the audit trail is one folder.
- **Pinecone** is shared memory. Index `briefcase` uses integrated embedding (`llama-text-embed-v2`), so the agent stores plain text and Pinecone embeds it server-side. Recall is **hybrid**: one lexical pass and one semantic pass, fused client-side with reciprocal rank fusion. That fused result is what each stand-in reads before it drafts.
- **Deepgram** speaks. `aura-2-thalia-en` turns the drafted handover into an mp3 voice brief.
- **Particle.ai** thinks. `particle-1` over the OpenAI-compatible surface, reached through the Sprites connector gateway.

### Credentials never touch the Sprite

There is no API key, token or secret in this repository or on the Sprite filesystem. Every provider call goes through the Sprites connector gateway at `http://sprite.internal/v1/gateway/<provider>/…`, which injects credentials upstream. The app code sends no `Authorization` header at all.

## Layout

```
orchestrator.mjs        dashboard, /api/state, /api/diag, /api/handover, /api/seed, /api/voice
standin.mjs             one worker per duty: recall, draft, file, speak, trace
lib/gw.mjs              connector discovery and no-auth gateway fetch
lib/box.mjs             browse, read text, upload text, upload bytes
lib/pc.mjs              briefcase index: upsert, hybrid search (RRF), probe
lib/llm.mjs             connector preference chain, path candidates, reasoning-budget retry
lib/dg.mjs              speak (aura-2) and listen (nova-3)
lib/trace.mjs           append-only trace, mirrored into Pinecone
public/index.html       the dashboard
seed/*.txt              the six documents used in the demo briefcase
```

## Endpoints

- `GET /api/state` — connectors, stand-ins, artifacts, trace
- `GET /api/diag` — connector status, Pinecone control plane + index + hybrid search probe, LLM readiness
- `POST /api/handover` — dispatch all stand-ins, returns a `runId`
- `POST /api/seed` — push `seed/*.txt` into the briefcase
- `GET /api/handover/audio` — one spoken summary of the whole run

## Notes from building it

- The connector gateway base already carries the upstream `/v1`, so the chat path is `<base>/chat/completions`. Appending `/v1` again gives a 404 from the gateway, not from the provider.
- `particle-1` is a reasoning model and its thinking spends the same `max_tokens` as its answer. A draft that comes back empty with `finish_reason: length` is not a failure, it is a starved budget; the client triples the budget and retries once.
- Box through the gateway accepts the plain content GET. `?download=1` and `?representation=text` are rejected.

## Run it

```bash
fly sprites exec -o <org> -s <sprite> -- bash -lc 'cd /srv/understudy && node orchestrator.mjs'
```

Connectors required on the Sprite: `box`, `pinecone`, `deepgram`, and a Custom API connector pointed at `https://api.particle.ai/v1`.

---

Built By Harish Kotra · https://harishkotra.me
Checkout my other builds · https://dailybuild.xyz
