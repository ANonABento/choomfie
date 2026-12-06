# Brains: routing, context and delegation

> Decisions and design for brains. The open work is consolidated in [roadmap.md](roadmap.md); the work list at the bottom of this file is the detailed history behind it.

How brains pick models, keep context, switch and call each other: the decisions, and what's left. How to use the free brain is in [free-brain.md](free-brain.md); the checklist lives in [roadmap.md](roadmap.md) Phase 15.5.

## Three commands, three questions

| Command | Answers | Default |
|---|---|---|
| `/brain` | which system answers here: `claude`, `waymond`, `free`, `groq`, … (also `gemini-web`, `antigravity`, `opencode`) | — |
| `/mode` | what kind of work: code, plan, cad, research | plain chat |
| `/model` | which model inside that brain (`Brain.models()`) | Claude: configured model · a provider: its best free model · free: `auto` |

Routing buckets (chat, quality, code, …) are internal to `free`; they are not modes.

## Where context lives

Choomfie's chat store (`chats` / `chat_bindings`) is the **index** for every brain: one chat per (location, brain), with its title, mode, model and a pointer to the real conversation.

| Brain | Conversation stored in | Pointer | `/compact` |
|---|---|---|---|
| Claude | Agent SDK session on disk | session id | summary → fresh session seeded with it (auto at ~120k / 80 turns) |
| Waymond (web) | the site (Ambition) | site conversation id | `/compact` asks the site for a summary and seeds a fresh conversation with it |
| free / a provider brain | `<data>/apibrain/transcripts.db`, keyed by chat id | — | rolling summary past 70% of the budget, or now with `/compact` |
| free, web member | the site, plus a text copy in free's transcript | site conversation id | as Waymond |

`/clear` starts a new chat id for (location, brain); `/resume` re-binds an old one. Nothing is deleted.

**The Discord thread is the one transcript every brain writes to.** That's what lets a handoff work without any backend exporting its history.

## Context and memory: measured Dec 1, and the design

### What each brain pays for context

Brains are billed differently, so the same 500 tokens cost different things:

| Brain | Billed by | What extra context costs | So |
|---|---|---|---|
| Claude (subscription) | usage weighted by tokens; a cache read is ~10% of fresh input | almost nothing if it sits in the cached prefix; a full re-read of everything after it if it changes | **order matters more than size**: stable things first, anything per-turn last |
| API brains (free tiers) | requests and tokens per minute/day; nothing reliably cached | every token, every call (the whole transcript is resent) | **size is the cost**: hard per-call budget |
| Web brains (Waymond, Gemini) | messages; the site holds the conversation | bloat in the site's conversation, and drift when the same frame repeats | **send once per conversation**, a one-line reminder after |
| Harnesses (agy, OpenCode) | a weekly or per-request quota; the CLI holds context | same as web | once per conversation; the CLI reads its folder's AGENTS.md itself |

### Measured (Dec 1)

**Claude daemon sessions** (9 sessions, Nov 8–16, from the SDK transcripts):
- Every session starts at ~20k tokens. Choomfie's share is ~0.7k: MCP instructions (persona + rules, 452) and the daemon append (223). Choomfie's 36 tools (~4.4k tokens of schemas) are **deferred**: names only, loaded with ToolSearch when used.
- Cache works: 91–98% of input tokens were cache reads, one cache break in 9 sessions. Resident size is not where Claude's cost is.
- Long sessions grow from tool results: in the two biggest (88 and 41 calls, peaking at 166k), almost all of it was `Read` of images (CAD renders). Persona and memory are noise next to that.
- **The owner's setup leaks into the bot's sessions** despite `settingSources: ["project"]`: a skill listing (~1.8k tokens: dataviz, artifact-design, …), the subagent listing (~1k), `~/.claude/CLAUDE.md` (found walking up from the chat home, which sits under `~/.claude/`; it says "never run subagents"), and the owner's email in session context. All cached, but it's clutter the persona doesn't need and instructions meant for the owner's own sessions.

**Memory:** Choomfie's store is **empty**: 0 core memories, 0 archival, 0 embeddings. Nothing writes to it. The only memory being written is Claude Code's own auto-memory in the daemon's home project (one entry), which no other brain sees. And if it weren't empty, core memories ride in the MCP instructions under a 2,048-character cap that persona + rules already fill to 1,809, so about 240 characters would fit before they're dropped; they're also frozen at worker start.

**API brains** (329 logged calls): an answer's prompt is ~350–600 tokens (system prompt ~160: persona and Discord rules); the classifier costs ~365 tokens a call, as much as an answer. Lean already; the embeddings stage cut classifier calls 37%.

**Web brains:** Waymond (331 turns, the most-used brain) gets its mode frame on **every** message: `auto` is ~715 tokens (others 340–690), so ~235k tokens of repeated frame went into Ambition conversations. Gemini web gets the local-tools guide (~300 tokens with `#!ask`) on a conversation's first message and a 25-token reminder after: the pattern to copy.

**Harnesses:** the raw message only, no persona or memory. Fine for now.

### Design: one context store, injected per brain

**One store, three kinds of item**, all in Choomfie's SQLite (the existing `archival_memory` + `archival_memory_embeddings` tables, plus a `kind` and scope):
- **Memories:** facts about the owner, people, projects ("prefers lean prints", "robot lives at trashcam.local"). Scope: global or a location.
- **Lessons:** what a task taught, tagged with its mode (the brain library's `lessons/`).
- **Know-how:** mode guidance split into small chunks (library `core/`, `checklists/`), tool guides (`#!run`, `#!ask`), retrieved instead of framed.

**Pinned vs retrieved.** Persona, security rules and Discord rules stay pinned (small, stable, every brain). Everything else is retrieved per message: embed the message (local Ollama, ~10 ms, already used by the classifier), take the top-k above a similarity floor, stop at the brain's budget.

**Injected where each brain pays least:**

| Brain | Where | Budget |
|---|---|---|
| Claude | a `<context>` block after the `<channel>` block in the turn's message (never in the system prompt, which would break the cache; the channel block stays byte-identical) | ~1k tokens; only items not already given in this session |
| API brains | appended to the system prompt for that call | ~300 tokens; none for a `chat`-bucket message under 3 words |
| Web brains, harnesses | with the first message of a site conversation, after `/compact`, and on a mode change; afterwards only items new to this conversation | ~1.5k on open, ~200 after |

**Who writes memories** (the missing half: today nothing does):
- The owner, explicitly: `/memory save`, and "remember that …" in any brain (Claude through `save_memory`; others through a `Remember:` line Choomfie strips, like the planned `Lesson:` line).
- Automatically, at the moments a summary is already made (Claude's compaction handoff, free's rolling summary, a web brain's `/compact`, a `/brain` handoff): free's summarizer also pulls out durable facts as candidate memories. Candidates are saved as low-confidence and promoted when they come up again; nothing is invented from a single message.
- Decay: never-retrieved items lose rank over weeks and get archived, not deleted.

**Privacy: memories are not all safe to send everywhere.** Gemini's free tier trains on prompts; NVIDIA's trial forbids production; web sites keep everything. Each item carries a sensitivity (`private`: Claude and local models only; `normal`: any brain). Default for auto-extracted memories is `private` until the owner says otherwise.

### Steps, smallest first

1. **Free wins** (Dec 1):
   - [x] Waymond's frame once per conversation (and on a mode change, a new conversation, or after a restart), a one-line reminder after: `frameOnce` in the web-brain kit, on for Waymond. The cad eval is single-turn, so it can't see this; the check is live: a code task, then a follow-up in the same thread, and the follow-up still runs `swe.sh check` and answers in the patch format. If it drifts, turn `frameOnce` off for Waymond.
   - [x] Daemon chat home out of `~/.claude/` (`~/.local/share/choomfie/home`), which stops `~/.claude/CLAUDE.md` loading. Chats already in the old home keep it (a resume needs its cwd).
   - Kept: the skill and subagent listings (~2.8k tokens, cached). The SDK's `skills` option could hide them, but pdf/docx/xlsx are things a Discord bot can use.
   - Moved to step 2: core memories out of the 2,048-character MCP instructions. The store is empty, so nothing is lost meanwhile, and step 4 replaces where they go anyway.
2. **The store and retriever** (Dec 1): `lib/context-store.ts` on `archival_memory` (+ `kind`, `scope`, `sensitivity`, `source`, `hits`), vectors in `context_embeddings` (nomic-embed-text with its `search_query:` / `search_document:` prefixes, ~11 ms a lookup). `bun run context import|list|search|eval`.
   - [x] Claude Code's auto-memory imported one way (decided Dec 1): every `~/.claude/projects/*/memory` file except `reference` ones, split into ~700-character chunks led by the memory's description, all `private`. Re-running replaces what changed and drops deleted files; the files themselves are untouched. First import: 208 items from 59 files in 11 projects.
   - [x] Eval set in the data dir (`context-eval.json`, not the repo: it's about the owner's projects), 40 messages, 7 of them small talk. Floor 0.65: 91% of messages get a right item (85% as the first), 88% precision, silent on all small talk, ~760 characters. The set was written with the memories in view, so real chats will score lower.
   - Weak spot: general preferences ("simple designs", "filament cost") lose to a specific project's notes for a generic print request. Candidates: always include short `feedback` memories whose topic matches, or a second pass per kind. Decide when step 4 shows it on real messages.
   - Auto-extracted memories default to `private` (decided Dec 1); what the owner saves on purpose is `normal`.
**Paused Dec 1 after step 2.** The owner uses the bot as a dispatcher (Waymond tasks carry their own context) and the store sat empty for weeks without anyone missing it. Research for step 3 (Hermes, Muse, Mem0, Letta, OpenClaw, ChatGPT/Claude, Zep) is in the Dec 1 session; the short version: explicit "remember that…", extraction at compaction time (OpenClaw's pre-compaction flush) on a local model, near-duplicate check before saving, facts about the owner only (Muse drew criticism for profiling other people). Revisit with always-on mode, which needs context anyway.

3. **Writers:** `Remember:` lines, extraction at summary time, decay.
4. **Wire it in:** API brains first (cheapest to measure), then web brains on conversation open, then Claude's per-turn block.
5. **Library migration:** Waymond's `core/` and `checklists/` as know-how items, `lessons/` as lessons; mode frames shrink to what's left. Kept only if the benchmark doesn't drop (the brain library's rule).


## Decisions

1. **Routing: API models float, stateful members lock** (decided). Alternatives weighed:
   - re-route every message;
   - a sticky threshold;
   - route once and lock;
   - start small and step up;
   - suggest but don't switch.

   - **Why this one:** switching between API models loses nothing (one shared transcript), so each message gets the best one. Switching into or out of a web brain loses its work state, so that only happens:
     - on the first message;
     - through a member mode;
     - or by your click ("Hand this to Waymond").
   - **Once a web member has answered, it holds the chat** (`chat.model`) until `/model auto`.
   - **A holding member that fails never moves silently:** Retry · Answer with another model.
   - **One-turn override:** an image the pinned model can't see goes to a vision model.
2. **`/mode` = work modes only** (decided). In `free` it lists the web members' modes; picking one routes to that member.
3. **`/model` belongs to the brain** (decided). Each brain lists its own models; the pick is stored on the chat.
   - Provider brains (`/brain openrouter`) stay, with `/model` over their free models.
   - `free` offers `auto`, any member, or `member:model`.
4. **`/compact` for any brain** with `Brain.compact()`.
5. **`/brain <id>` carries context** (decided, built). The new brain gets this location's latest Discord messages as a one-time chat note with its next message (`lib/handoff.ts`). `carry:false` skips it; `/clear` starts fresh.
   - **Later:** a cheap-model summary instead of the raw excerpt, or Claude's compaction summary when the old brain is Claude.
6. **`ask_brain` → `delegate`** (decided, built). `delegate(to, task, chat_id, …)`.

## Parked: modes rework

Unparked Dec 1 as part of [Context and memory](#context-and-memory-measured-dec-1-and-the-design) (step 5). Today a mode is a fixed prompt frame added to every message, which risks context poisoning: it can pull a model off what it's good at. Direction:

- **Global but soft:** a mode works for any brain. It's guidance the model can draw on, not a frame forced onto every turn.
- **Retrieved, not fixed:** mode know-how lives in a store with embeddings (snippets, checklists, examples). Only what's relevant to this message is pulled in. This shares a backend with the memory rework.
- **Benchmarked:** before a mode ships, it's measured against a baseline. Each mode must beat no-mode on its own tasks without regressing general ability. It would use the same benchmark harness as model ranking (proposed, not built yet).

## Proposed: no hardcoded models — discovery and ranking

**Built (Nov 23):** buckets name needs (fast · strong · vision · long · tiny); candidates come from the live lists; each is tried once to learn whether it answers on a free key; the order comes from traits in the listing and the id, plus measured latency. Config can still pin. Details in [free-brain.md](free-brain.md#which-models).

**Still proposed:** replace the name-based guess with evidence:

**What counts as evidence:**

| Signal | Source | Measures | Noise |
|---|---|---|---|
| Errors, latency, limit hits | every call (already recorded by health and quota) | reliability, speed | low |
| Probe benchmark | `apibrain doctor --rank` and a weekly run: a few prompts per bucket with checkable answers (exact answers, code that must pass a test, JSON that must parse), plus a coherence probe (a short multi-turn chat that must stay consistent) | capability, and coherence over turns | low, but narrow |
| Implicit | **Bad:** "Try a bigger model", Retry, Hand off, `/stop`, a quick rephrase of the same ask, "no / wrong / that didn't work". **Good:** the chat moves on, "thanks", a plan task whose CI passed | outcome | high: harder tasks take more turns anyway |

**How the evidence becomes an order:**
- Scores are per **model × bucket**, compared only within a bucket, so a hard code task isn't measured against small talk.
- A bandit (Thompson sampling) keeps mostly using the best and sometimes tries a newcomer, so a new free model earns its place without anyone editing a list.
- The probe benchmark gives a new model a starting score. Real use refines it.
- **Capability vs coherence are kept as separate scores:**
  - **Capability:** solves the task. Probes, CI results, the implicit signals that follow.
  - **Coherence:** stays consistent with the persona and earlier turns. The multi-turn probe, plus a cheap grader over a few sampled real chats now and then.

  A model can be strong at one-shot answers and still drift over a conversation.
- **No 👍/👎 (decided Nov 24):** asking for votes is noise in the chat; implicit signals do the job.
- **Improves with use:** scores live in the data dir. Later they join the memory layer, so preferences ("you like short answers", "this model's code needs fixing for you") travel with you. That needs a separate discussion.

## Hand off to any agent (built)

Instead of "Hand this to Waymond":
- **Hand off to…** offers one button per agent that could take the job, and you choose.
- **Agents declare what they can do** (`Brain.capabilities`: `agentic`, `image-gen`, `web-search`, …), so no bucket names a brain.
- **Today's lock applies to whoever you pick.** It holds the chat until `/model auto`, and if it fails you get Retry or Answer with another model.

## The classifier

- **Default:** the best models for the need `tiny` from the live lists, models seen thinking first ranked lower (today Groq `qwen3.8-27b`). If none answers within 2.5s, local keyword rules.
- **Dropped:** the Jev-style classifier (label scores from token probabilities). The embeddings stage below does the gating; see the work list.
- **Cost:** each call spends the classifier provider's daily requests, once per message (messages of three words or fewer skip it).
- **Google has no dedicated classifier model.** Options:
  - Flash-Lite as a zero-shot classifier (reported ~500 RPD free);
  - **`gemini-embedding`** (reported ~1,000 RPD free) as an embeddings classifier: embed each bucket's examples once, then per message one embedding and a nearest match. That's cheaper, faster and steadier than asking a model.
- **Fully local:** the same embeddings classifier on Ollama (`nomic-embed-text` or similar, tens of ms on this Mac). Built: it answers alone when sure (≥ 0.8), measured with `apibrain eval`. Zero-shot stays as the tie-breaker for low-confidence matches.

## Providers

**In:** OpenRouter, Groq, Gemini, NVIDIA NIM, SambaNova, Cloudflare Workers AI, Ollama.

**Added since** (one file each):
- **Mistral free mode** (limits only visible after login);
- **Cohere trial** (1,000 calls a month: a spare);
- **LM Studio** (local, OpenAI-compatible, like Ollama);
- **Z.ai GLM Flash** (not in the research pass; verify first).

**Not standing free tiers** (as of Nov 2026):
- **Cerebras:** a $5, 30-day credit after adding a card.
- **GitHub Models:** retired 30 July 2026.
- **Hugging Face:** no included inference credits for free users.
- **DeepSeek API:** paid only.
- **Fireworks, Together, DeepInfra:** one-time signup credit.
- **Amazon Kiro:** IDE-only, and bans automation.

**Terms that matter for a bot answering other people:**
- NVIDIA's trial forbids production use.
- Gemini's unpaid tier trains on prompts, can't serve users in the EEA, UK or Switzerland, and requires 18+.

Both are in [free-brain.md](free-brain.md#getting-keys).

**Key setup:** `bun run apibrain keys` (done Nov 24): lists what's set with a note per provider, opens each key page, takes the key without echoing it, checks it, writes the data dir `.env` (0600).
- **Not through Discord:** a pasted key would pass through Discord's servers.

## Delegation: one agent asking another

Different from routing: routing picks **who answers the user**; delegation is **a tool an agent calls mid-task**.

- **Exists:** `delegate` (`lib/tools/brain-tools.ts`, owner only). Claude can hand Waymond an image job and get the files back. Any registered brain works, `free` included.
- **Built: capabilities.** Optional `Brain.capabilities` (`image-gen`, `web-search`, `code-exec`, `vision`, `long-context`). `delegate`'s description and errors list who can do what, so Claude picks the right brain without being told.
- **Built: Claude offloads cheap work to free.** `delegate to:free` (optionally `model:`) for bulk summarising, translation, first drafts. That saves Claude usage.
- **Escalation, small → big:**
  - **Hard failures** (too large, errors, an unreadable reply) already fail over inside `free`.
  - **Quality failures** ("the fix didn't work") can't be detected reliably. They're the user's call: a `Try a bigger model` button under API answers, re-running that turn on a bigger target with the same transcript.
- **Not built:** free API models get no tools today, so agentic work goes to Waymond, a harness, or Claude. A shared tool loop for them is on the work list.

## Work list

**Done:**
- [x] Routing policy (decision 1), with the Hand-to, Retry and Answer-with-free-models buttons.
- [x] `/mode` in free = members' work modes.
- [x] `/model` per chat for any brain.
- [x] `/compact` for any brain with `compact()`.
- [x] Context carried on `/brain` switch.
- [x] `delegate` rename.

**Done (Nov 23, after the first real test):**
- [x] Call log: every request and routing decision in `apibrain/calls.jsonl`; `bun run apibrain log [--full]`.
- [x] No model ids in code: candidates from live `/models`, newest per family, ranked per need (fast, strong, vision, long, tiny) from size, tier, context, latency and scarce quotas. Buckets name needs.
- [x] Each listed model tried once (`meta/apibrain-models.json`); `limit: 0` = `not_free`, skipped and re-checked weekly. Doctor shows what each bucket routes to now.
- [x] `/restart` from a terminal: a keeper process starts the daemon again.
- [x] `/plugins list|enable|disable` with name autocomplete.
- [x] Image requests count as `agentic` (Waymond is offered).
- [x] API models no longer sign replies with the persona's name.
- [x] Daily quotas reset in the provider's zone (Gemini: Pacific).
- [x] `/status` shows the brain here reporting on itself; Claude's daemon fields are labelled Claude. `/usage` adds the free/API brains' use today (in foreground mode too).

**Done (Nov 24):**
- [x] `bun run apibrain keys` (list, add, setup).
- [x] 11 more providers: Cerebras, Mistral, Cohere, Z.ai, Aion, AxForge, Gonka, Runcrate, and keyless Kilo, LLM7, OVHcloud. Model lists parsed in each one's shape; every one probed.
- [x] Tables rewritten for Discord, and speaker labels cut, on our side for every brain; the "don't sign your name" and "several people" prompt lines removed.
- [x] Tool work that falls to a text model: told so for that turn only, and the reply says Waymond couldn't take it. The log records when a hand-off button was offered.
- [x] **Optimization stage, first pass (Nov 24).** Measured on real calls before cutting anything:
  - Classifier output was the waste: gpt-oss-20b spent 63–136 tokens (mostly hidden reasoning) per one-line JSON. Each model is now remembered as thinking-first or not (from `reasoning_tokens` / a `reasoning` field, kept in `apibrain-models.json`); for the `tiny` need a thinking model ranks below a plain one, so the classifier moved to Groq qwen3.8-27b (13 tokens, ~200 ms). A known thinker still on a one-line job gets `reasoning_effort: low` (gpt-oss-20b: 74 → 32 tokens); a provider that refuses the field (LLM7) is asked again without it and never sent it again.
  - An answer that was all thinking (budget spent before any text) fails over instead of posting nothing; a probe counts it as answering.
  - Probe timeout 30s → 15s (a timeout isn't recorded anyway; it's retried later).
  - `stripThinking` also drops a lone `</think>` prefix and an unclosed `<think>` tail, so stored turns never carry reasoning.
  - Not worth doing yet: the persona system prompt is ~210 tokens and a first answer's whole prompt ~290; per-bucket history would save ~100 tokens a call.
  - Moved to stage 2: a local / probability-scored classifier.
- [x] OpenRouter's free models back (endpoint paths); SambaNova's "payment method required" benches the key a week (`no_credit`); Z.ai's free GLM flash models via `unlistedModels`; a keyless provider's auth error is about the model, not the provider.

**Next, by stage** (order set Nov 24: apibrain stable, then web brains, then harness brains, then agents talking to agents). Each stage has an exit condition; the next starts when it's met.

**Stage 1 — Stabilize apibrain.** Exit: the test checklist passes on the restarted bot and nothing in `apibrain log` surprises.
- [x] Owner's test pass (Nov 24). Fixed from its log: a weak short follow-up ("5090 ones") now stays on the last bucket and model; a probe sweep stops after two limit refusals in a row (OVH's "per model" limit is shared in practice).
- [x] Commands audit, rest: `/persona` fine (read per turn, a switch restarts the worker); `/memory` — API brains now get core memories (capped 2k chars); `/config` gains `free.providersOff`, `free.footer`. `/stop`, `/clear`, `/resume` are in the owner's test pass.
- [x] Persistent benches: `no_credit` and `auth` key benches outlive a restart (by key fingerprint); `not_free` models already did.

**Stage 2 — Web brains.** Exit: adding a site and keeping it logged in is as easy as `apibrain keys`, and Waymond answers.
- [x] Waymond: "the message box never appeared" was a signed-out profile. Signed out, Ambition's `/chat` shows a public landing at the same URL instead of redirecting, so the URL check passed. The adapter now spots the landing (`loggedIn`, under a second) and says to log in; the composer selector also follows Ambition's redesign. Verified by the owner Nov 24.
- [x] `webbrain sites` / `webbrain setup`: every site, logged in or not (headless check, sends nothing), then `login` for the ones that aren't.
- [x] Multi-profile web brains (several logged-in profiles per site, each its own capacity unit). Nov 25: `webbrain login <id> --profile 2`; a browser per account, chats stay on theirs, quota (or one kind of it) moves new work to the next account.

**Stage 2b — Groundwork for media and more sites** (before the second web brain, so each new site is one adapter and a bucket line):
- [x] A `media` bucket (make an image, music, a video, a voice clip) beside `agentic`, its members the sites and Spaces that generate them; a reply's files come back as attachments (Waymond's path already does this). Nov 25: Waymond is its member until Gemini lands; a keyword rule backs the classifier.
- [x] Out-of-quota is a state, not a failure: an adapter reports "daily/weekly limit reached" (`QuotaReachedError`, with the reset time when the site says it), and free cools that member until then instead of retrying or marking it broken. Same for harness quotas (agy's weekly cap). Nov 25: shared error + `parseResetAt`; harnesses match a quota pattern on failed runs; a held chat is offered to a sibling member, no Retry.
- [x] Account hygiene, written down once: a spare account per site, human pace, low volume; a site whose terms forbid automation is marked as such in `webbrain sites`. Nov 25: `docs/webbrain.md` "Accounts and terms"; adapter `terms`; the new-web-brain skill fills both.

**Ranked: what to add** (set Nov 25; value for what free can't already do, then effort). Each web site via the `new-web-brain` skill: record one message, write the adapter, `doctor`, then one line in its bucket.

| # | What | Kind | Why | Free allowance (as researched; verify on adding) |
|---|---|---|---|---|
| 1 | ✅ **Gemini** (gemini.google.com, `/brain gemini-web`; Nov 25: chat, attachments in, images back, local tools, `media` and `research` first member. Free accounts get only Auto in the model picker. Not yet: Deep Research, music/video, Task mode) | web brain → `media`, `research`, `quality` | Image, music and video generation, Deep Research, Google-grade chat: the most free capability in one login | Daily caps per feature; unpublished counts |
| 2 | **Hugging Face Inference Providers** | API provider (one file: `router.huggingface.co/v1`, OpenAI-compatible, `HF_TOKEN`) | Hundreds of open models behind one key | Monthly credit for free accounts was documented as under $0.10 and reportedly removed Oct 15, 2026: check with `apibrain keys add huggingface` before relying on it |
| 3 | **Hugging Face Spaces** | new kind: a Space as a tool member (Gradio API: `@gradio/client`, call a Space's endpoint, files back) | Image, music, TTS, video, upscaling, odd one-off models; pick a few good Spaces per need, swap them in config | ZeroGPU: 5 min of GPU a day on a free account (resets 24h after first use); anonymous calls get less |
| 4 | **ChatGPT** | web brain → `media`, `quality` | Free image generation, the most-used free chat | Limited free messages and images per day |
| 5 | **Meta AI / Muse Spark** (meta.ai) | web brain → `quality`, `research` | Muse Spark reasoning, free on meta.ai; the separate Muse agent has a free weekly token cap (a card may be required) | Free, rate limits unpublished |
| 6 | **Perplexity** | web brain → `research` | Sourced answers; takes research off Waymond | Limited Pro searches a day, unlimited basic |
| 7 | **Claude.ai** | web brain → `quality`, `code` | Real Claude models without spending the subscription's Claude Code quota | Small free message cap |
| 8 | **DeepSeek** | web brain → `quality`, `code` | Strong free reasoning | Generous, unpublished |
| 9 | **Grok** (grok.com) | web brain → `research`, `media` (Grok Imagine) | Real-time X data, images. **xAI's Acceptable Use Policy (Aug 14, 2026) forbids driving grok.com with bots**: added anyway at the owner's call (the rules change often); spare account only, marked in `webbrain sites`, re-check the policy before enabling | Limited, unpublished |
| 10 | Le Chat, Copilot, Poe, DuckDuckGo AI Chat, Venice, HuggingChat | web brains, lower | Mostly models free already has via API; Venice and DuckDuckGo need no login | — |
| — | LM Studio, GitHub Models | API providers (stage 6) | Local server; GitHub's catalog | — |

**Stage 7 — Compare with other free-LLM projects and lists.** Exit: nothing on a maintained list is missing without a written reason. Check against cheahjs/free-llm-api-resources and similar lists, other "free router" projects (how they rank, rotate keys, detect quota), and the handoff's `free-providers.md`; every provider or site gets added, skipped with a reason, or parked here.
- [x] Dec 1 comparison. cheahjs/free-llm-api-resources is gone from GitHub (404). Checked instead: **mnfst/awesome-free-llm-apis** (14.5k stars; every provider on it is already in free), **open-free-llm-api/awesome-freellm-apis** (its status page calls all 23 providers "Operational", including the retired Grok-2, so its liveness means little), and the router project **OmniRoute**'s audited `FREE_TIERS.md` (per-provider allowance and a terms-of-service rating). Checked by reading public `/models` lists only, no sign-ups or chat requests.
  - **Candidates (each needs a key on a spare account):** **Ollama Cloud** (`ollama.com/v1`, 25 models incl. Kimi K3, DeepSeek V4 Pro, GLM 5.3, Mistral Large 4, Nemotron 3 Ultra; a small free allowance per session and per week, unpublished; one cloud model at a time). **Agnes AI** (`apihub.agnes-ai.com/v1`, OpenAI-compatible, ~30 RPM; free text models plus image and video generation, which would cover part of the media gap; a new company, so treat it as a trial). **Pollinations** (no key, text and images, throttled to one call every 6–15 s): maybe, as a last-resort image member.
  - **Skipped:** OpenCode Zen's API (its free models now work only from OpenCode itself, which free already runs as a harness); Chutes and glhf.chat (free tiers ended; glhf's site is down); xAI API (no free tier; the Grok-2 rows are stale); ModelScope, SiliconFlow, Tencent Hunyuan, Baidu ERNIE (mainland-China identity checks); LongCat (one-time grant after KYC); StepFun (no free LLM tier now); Perch AI and Cline (no API); BluesMinds, BazaarLink, api.airforce, Nara (resellers of others' models with unclear logging and terms); Hugging Face Inference (~$0.10 a month; Spaces stay parked as tool members).
  - **Ours, changed:** Cerebras's no-card tier is gone: a one-time $5 credit with a card on file (OmniRoute, Sep 2026). No key is set here, so nothing broke; the provider stays for an existing key, its note says so.
  - **Terms note:** OmniRoute rates Antigravity "avoid" because its terms forbid third-party tools using its OAuth login. Free runs Google's own `agy` CLI, not a proxy of its login, so this doesn't apply as-is; keep it on a spare account anyway.
- [x] Web-brain compact: ask the site for a summary, open a new site conversation seeded with it on the next message.

**Web brains run commands here** (Nov 25): local tools in the kit, owner only: a `#!run` code block, look-only commands at once, anything else behind a Run button. Covers "check my laptop" and commit/push without a harness's quota. Next: the same for free's API models (one shared tool loop), and git helpers that know the repo.

**Stage 3 — Harness brains.** Exit: the free CLIs (Antigravity, OpenCode) each answer as a brain (`/brain antigravity`) and can be an `agentic` member of free. (Codex and Gemini CLI have no free tier now.)
- [x] Harness kit (`@choomfie/harness`, plugin `harnesses`, Nov 24): one print-mode run per message, the CLI's conversation id resumed per chat, a folder per chat, attachments in, changed files back, `/stop`, read-only mode for anyone but the owner. First harness: Antigravity `agy` (free, weekly quota). See [harness.md](harness.md).
- [x] OpenCode as the second harness (Nov 25): Zen's free models, no account; `run --format json` events, `--session` resumes, `plan` agent read-only.
- [x] Harnesses as free members (Nov 25): a `local` bucket (work on this computer) → antigravity, opencode; offered / held like Waymond, and a **Back to auto** button under every holding member's reply.
- [x] Harness reports what changed (files, commands) into free's transcript on handback, not only its replies. Nov 25: `BrainReply.record`, from the folder diff and the agent's own tool events.
- [x] ACP (Agent Client Protocol) driver instead of print mode: streaming progress, tool approvals as Discord buttons, one protocol for agy, OpenCode, Gemini CLI, Goose. Nov 25: `packages/harness/acp.ts`, verified on both CLIs (session resumed, work recorded); print mode stays as `acp: false`.
- Researched Nov 24: Cursor CLI's free plan runs out almost at once; Gemini CLI's free serving ended (June 2026) and Qwen Code's free tier ended (April 2026); Codex needs a paid plan or key.

**Stage 4 — Agents talking to agents.** Exit: any brain can hand work to the right other brain mid-task and get the result back, and the user can hand a chat to any capable brain. (See "Delegation" and "hand off to any agent" above.)
- [x] `Brain.capabilities` (`agentic`, `image-gen`, `web-search`, `code-exec`, `vision`, `long-context`); `delegate`'s description and errors list who can do what. Nov 25: `agentic`, `local`, `web-search`, `image-gen`, `music-gen`, `video-gen`, `vision`, `long-context`; free routes media by kind and counts any capable brain as a member.
- [x] `delegate` from every brain, not only Claude: Waymond or a harness asking free for a cheap draft, free handing a tool job to Waymond. One call shape, depth-limited (no loops). Nov 25: web brains with local tools write `#!ask <id>` (`askBrain` → `delegate`, depth 2). Not for Waymond (its own tools, no local-tools guide) or harnesses (they'd need an MCP tool in their ACP session; not worth it for drafts).
- [x] Claude offloads cheap work: `delegate to:free` with `model:` (summaries, translation, first drafts).
- [x] "Hand off to…" one button per capable brain, replacing "Hand this to Waymond". Nov 25: up to 3 buttons.
- [x] Handoff summary by a cheap model (or Claude's compaction summary) instead of the raw excerpt. Nov 25: over 2,500 characters, free's summarizer condenses the older part (20s, else the raw excerpt); the last 3 messages stay word for word.

**Stage 5 — Classifier.** Exit: the labelled set picks the classifier and threshold by numbers, and the confidence it reports means something.
- [x] Nov 26: labelled set: 73 hand-written messages (`plugins/free/eval-set.ts`, not real chats, so nothing of the owner's is sent anywhere new) with an `alt` for honestly ambiguous ones; `bun run apibrain eval free` scores any stage (accuracy, misses, median/p90 latency, accuracy per confidence level), `--pace` for rate-limited models.
- [x] Nov 26: embeddings classifier, fully local (Ollama `nomic-embed-text`, ~10 per bucket `examples` in `buckets.ts`, top-3 mean cosine, confidence from the gap to the runner-up): 77% at 11 ms, and its confidence is real (≥0.8: 27/27).
- [x] Nov 26: pipeline: hard rules → embeddings (answers when ≥ `sureAt` 0.8) → zero-shot → the unsure embeddings answer → keywords. Every stage optional; a failing one falls through. 97% (same as zero-shot alone, which says 0.75–1.0 on everything) with 37% fewer calls; while Groq is rate-limited, 77% instead of keywords' 36%.
- [ ] ~~Jev-style classifier~~ — not built: the public demo would see every message with no guarantees, and a local Simple Jev server is a Python service and a bigger model for what embeddings + zero-shot already do at 97%. `classifierPipeline` takes any `Classifier`, so it can still drop in and be scored with `apibrain eval`.
- Left: the two misses are a cloud/local judgment ("write and run a scraper") and "time complexity of quicksort" (chat vs code). Real-chat accuracy is unmeasured; the turn log's routes would show it.

**Stage 6 — Routing quality and context.** Exit: a bucket's first pick is the best model that answers, by evidence; long chats keep what matters.
- [x] Nov 26: ranking from evidence, first signal: **Try a bigger model** (below). Each redo costs the redone model half a point for a week, saved in `apibrain-models.json`, up to two.
- [ ] Ranking from evidence, the rest: probe benchmark with checkable answers (`doctor --rank`), other implicit signals (rephrasing, hand-offs), bandit ordering. Deferred until the turn log has a few weeks of real routes to check them against; a benchmark of "say ok"-sized questions would rank on the wrong thing.
- [x] Nov 26: `Try a bigger model` button: under an API answer when a ready model ≥ 2× its size exists (not when you picked the model); answers again biggest first, replaces the small model's exchange in the transcript.
- [x] Nov 26: LM Studio (local, opt-in, port 1234).
- [ ] GitHub Models: not added. `models.github.ai/catalog/models` answered a bare `200 text/plain "OK"` from this machine with and without a token and the current API version header, so the catalog shape and free limits couldn't be checked; the docs say limits vary by model tier (low / high / custom). Retry from another network.
- [x] Nov 25: a model failing in a row (busy, 5xx, timeout) ranks a point lower per failure, up to three, until it answers (in memory); OVHcloud opt-in (1 answer in 45).
- [x] Nov 26: probing: a busy / rate-limited / timed-out probe is a saved `pending` record — not a refusal, not probed again for 6 hours (restarts included). Non-chat filter now catches PII, safety, `gliner`, `nvclip`, reward and parser models (three of the 22 refusals on record were these). Lazy probing (only what a bucket would pick) left: the sweep costs ~100 tiny calls once, then only new models. **Dec 1: no automatic probing at all** — real calls teach it (roadmap "Find models without spending requests"); `doctor --probe` by hand.
- [x] Nov 26: compaction: a model with room for the whole chat gets the original turns, not the summary; summary under fixed headings (goals, decisions, facts, open questions, verbatim code and numbers). Token count stays chars/4 — each provider tokenizes differently, and the budgets already leave 10% slack.

**Later (roadmap only):** always-on / ambient mode, non-LLM freemium beyond what Gemini, ChatGPT and Spaces cover (TTS like Edge TTS, search APIs like Tavily or Exa, embeddings).
