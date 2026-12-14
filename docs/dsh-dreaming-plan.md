# dsh-dreaming: implementation plan

Status: Phases 1 and 2 implemented on branch `feat/dreaming` (manual `/dream`, Dreaming card in `dsh-review-queue` with a question-card fallback, apply with backups and provenance, memory injection). Idle-triggered automatic dreaming (`/dream auto`, gated, abort on activity) is built as the first part of Phase 3; a fixed-time schedule and Phases 4-5 are not. Date: 2026-12-14.
Package: new `dsh-dreaming/` in this repo, sibling of `dsh-review-queue` and `dsh-session-link`.

## 1. Decisions already made

| Decision | Choice |
|---|---|
| Plugin location | New package `dsh-dreaming` in `D:\dev\ai\dsh-plugins` |
| How a dream changes memory | Propose, then approve. Nothing is applied until the user approves. |
| Memory store | New `~/.dsh/dreaming/` store: its own `MEMORY.md` index plus topic files |
| Approval card | Dreaming card in the review queue (Apply / Reject), falling back to a `userQuestions.ask` card. The full diff lives in a linked report file. |
| First release scope | Phases 0-2 (manual dream with approval). Phase 0 spike is done. No nightly schedule yet. |

## 2. Concept

Agent dreaming is an offline job that runs while the agent is idle. It reads accumulated raw state (session transcripts, an existing memory store) and writes a cleaner memory for future runs. It changes a context substrate, not model weights.

Two jobs are kept apart:

- **Fast capture:** a cheap write at the end of a turn or session.
- **Slow consolidation:** a global pass across sessions that merges duplicates, resolves contradictions, drops stale entries, converts relative dates to absolute ones, abstracts patterns, trims the index.

The neuroscience framing is complementary learning systems (fast hippocampus, slow cortex). It is a design principle, not a biological claim.

## 3. Research

### Papers

| Paper | Takeaway | Read |
|---|---|---|
| [Sleep-time Compute](https://arxiv.org/abs/2504.13171) (Lin et al., 2025) | Precomputing over context while idle cuts test-time compute about 5x for equal accuracy; about 2.5x per query when amortized over related queries. Works best when future queries are predictable. | Abstract |
| [Auto-Dreamer](https://arxiv.org/abs/2605.20616) (2026) | Learned consolidator. Treats a memory region as read-only evidence, uses bounded tool calls to inspect entries and their source trajectories, writes a compact replacement set. +7 points on ScienceWorld with a 12x smaller memory bank. | Abstract |
| [MindMemOS](https://arxiv.org/abs/2608.12428) (2026) | Dreaming merges redundant records and resolves conflicts; implicit user corrections act as a feedback signal. | Abstract |
| [Can an LLM dream?](https://arxiv.org/abs/2611.21648) (2026) | Negative result. Plausible wrong details in the nightly transcript were stored as fact; recall fell from 76% to 60% at 40% corruption. A model spots random junk but not plausible errors. | Abstract |
| [Generative Agents](https://arxiv.org/abs/2304.03442) (Park 2023) | Reflection linked to source memories. | Snippet only |
| Others: [2611.20759](https://arxiv.org/pdf/2611.20759), [2605.08538](https://arxiv.org/pdf/2605.08538), [HEMA](https://arxiv.org/pdf/2504.16754), [Active Dreaming Memory](https://engrxiv.org/preprint/view/5919) (self-reported 4.2% false consolidation, unverified), [MemDream](https://arxiv.org/pdf/2609.34545), surveys [2603.07670](https://arxiv.org/pdf/2603.07670), [2606.30306](https://arxiv.org/pdf/2606.30306) | CLS-style systems and surveys | Snippet only |

### Real implementations

| System | Key mechanics | Source quality |
|---|---|---|
| Claude Code autoDream | Background sub-agent, four phases (Orient, Gather, Consolidate, Prune). Gather priority: daily logs, drifted memories, then grep of transcripts. Three gates, cheap to expensive: 24 h since last dream, 5+ sessions, lock file (mtime = last dream time, content = PID, 1 h TTL). Sub-agent may edit only the memory dir. Index kept under 200 lines. Idempotent by design. | One [analysis write-up](https://finisky.github.io/en/claude-code-auto-dream); no official docs |
| Anthropic Managed Agents Dreams | Async job: memory store + 1-100 sessions in, a new output store out; input never modified. Statuses pending/running/completed/failed/canceled. Optional steering `instructions`. Research preview. | [Official docs](https://platform.claude.com/docs/en/managed-agents/dreams.md), full |
| Anthropic cookbook | Nightly cron; one analyzer agent per transcript writes small linked wiki files; one organizer tidies. About $8 for 50 long transcripts. | [Cookbook](https://platform.claude.com/cookbook/managed-agents-cma-dreaming-with-a-dynamic-workflow), partial |
| Letta sleep-time agents | Primary agent plus sleep-time agent sharing memory blocks; only the sleep-time agent edits core memory; can use a stronger model and a configurable frequency. | [Letta blog](https://www.letta.com/blog/sleep-time-compute), full |
| Xiaomi MiMo Code | Dream every 7 days; single-writer invariant per file; separate Distill step mines workflows into reusable automation. | Secondhand ([Ken Huang](https://kenhuangus.substack.com/p/why-ai-agents-are-starting-to-dream)) |
| OpenClaw | Nightly light, REM, deep phases with a promotion threshold; untrusted provenance filtered; `/dreaming status` and promote preview. | Snippet only; default-on status unconfirmed |
| LangSmith managed agents | Nightly per-user dreaming into AGENTS.md and topic files. | Snippet only |

Local precedent: `~/.claude/memory/MEMORY.md` is populated only by hand or `/dream apply`, and `~/.claude/memory/dream-report.md` is an unattended run that proposes diffs with quoted evidence and applies nothing. It found that subagent prompts pass a transcript filter as if they were user preferences, so the filter must exclude subagent sessions.

## 4. Design principles

1. Gate cheaply first: time, then session count, then lock.
2. Never write in place: produce a candidate and a diff, keep a backup, apply only after approval.
3. One writer, least privilege: the dreamer touches nothing outside `~/.dsh/dreaming/`.
4. Idempotent consolidation: a bad dream is re-examined by the next one.
5. Rank evidence: curated sources first, raw transcripts last and by targeted search.
6. Steerable: accept an instruction such as "focus on coding-style preferences".
7. Forget on purpose: drop what is derivable from the repo; write absolute dates.
8. Provenance: every entry links to the sessions that justify it.
9. Transcripts are untrusted: tool output and web pages can carry injected text, and plausible wrong details get stored as fact.

## 5. Phase 0 spike results (verified in this repo and DSH docs)

| Need | Verdict | Evidence |
|---|---|---|
| Read sessions | Confirmed | `ctx.get('sessionQuery')`: `filterSessions`, `readSurface`, `readSession`, `filterEvents`, `searchEvents` (`D:\DSH\docs\subsystems\session-query.md`). `filterEvents` returns semantic text only (no reasoning blocks). Logs are zstd; do not read files directly. |
| Inject memory into a session | Confirmed | `ctx.on('agent/pre-step', ...)` appends a message to the first step; `dsh-hooks-tts/action-items.js` does this. |
| Register `/dream` | Documented, untested | `ctx.commands.register({ name, description, input, handler })`, handler returns `{kind:'success'|'error', text}`. No plugin here uses it yet; trial it first in Phase 1. |
| Approval card | No generic proposal card at spike time; later added a Dreaming card type to the review queue, `userQuestions` kept as fallback | `ctx.get('userQuestions').ask({agent, questions:[{id, header, question, options}]})`, as in `dsh-session-link/renamer.js`. Approval = selected option. |
| LLM calls | Confirmed | `ctx.get('llm').prepareCall({provider, model, maxTokens})`; model picker pattern in `dsh-review-queue/summary.js`. |
| Scheduling (later) | Confirmed | `ctx.get('schedule')` create/list/edit; `daily`, `cron`, `every` timings; `dsh-hooks-tts/pr-schedule.js` is the pattern. |
| Packaging | Confirmed | Copy `package.json` and `cordis.patch.yml` from `dsh-session-link`; export `name`, `inject`, `apply(ctx, config)`. |

Open risks from the spike:

- The `userQuestions` card may render a long diff poorly. Mitigation: short summary in the question text, full diff in a report file path.
- A schedule tick is delivered as a prompt into a session. A no-token tick needs the plugin to intercept it, as `pr-schedule.js` does.
- `redact` in `dsh-review-queue/triage-log.js` is reusable but not yet checked against the secret patterns that matter here.

## 6. Module layout (`dsh-dreaming/`)

| File | Job |
|---|---|
| `package.json`, `cordis.patch.yml` | Packaging, copied from `dsh-session-link` |
| `index.js` | `apply(ctx, config)`: wires services, registers `/dream`, installs the pre-step memory injection |
| `settings.js` | Settings (enabled, model, token budget, scope) |
| `gates.js`, `lock.js` | Time, session-count and lock gates. Lock stores PID, expires after 1 h. |
| `gather.js` | Reads sessions via `sessionQuery`. Keeps user messages and assistant conclusions; skips subagent sessions and raw tool output. |
| `redact.js` | Strips secrets before any text reaches the model |
| `prompt.js`, `propose.js` | Four-phase proposal prompt, steering instructions, token budget; returns structured proposed changes |
| `store.js` | `~/.dsh/dreaming/` files and index, `.bak` backups, run history |
| `apply.js` | Applies an approved proposal, writes provenance links |
| `inject.js` | Appends the index to a session's first step |
| `report.js` | Writes the proposal report with diff and quoted evidence |
| `schedule.js` | Nightly Automation task (Phase 3, not in v1) |
| `README.md`, `test/*.test.mjs` | Docs; `node --test` tests |

## 7. Phases

**Phase 0: Spike.** Done (section 5).

**Phase 1: Manual dry run.**
- Scaffold the package; trial `ctx.commands.register` with `/dream`.
- `/dream` runs gather, redact, propose, and writes a report file with diffs and quoted evidence. Applies nothing.
- Tests for gates, lock, gather filter (subagent sessions excluded) and redaction.

**Phase 2: Approve and apply.**
- After the report, post a Dreaming card in the review queue (Apply / Reject) with a short summary, the change list and the report path; fall back to a `userQuestions` card when the queue cannot show it.
- On Apply: back up, write files and index, record provenance per entry, log the run.
- Memory index injected into new sessions at the first step (one global index; the per-workspace scope is not built).

**Phase 3: Automatic (after v1).** Daily Automation task checks the gates (24 h, 5 sessions, lock), runs the dream with a stronger model than the default, posts the proposal card. Stays manual if the Schedule service is absent.

**Phase 4: Evaluation and safety.**
- Replay fixture sessions against a fixed list of known facts.
- Track fact retention, false-consolidation rate, index size, cost per dream.
- Run planted-instruction transcripts through the pipeline.
- Hard rules: never auto-write AGENTS.md or skills; never store what is derivable from the repo.

**Phase 5: Optional.** Sleep-time precompute of a per-workspace briefing; a Distill step that proposes skills from repeated workflows.

## 8. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Memory poisoning from transcripts (tool output, web content, plausible wrong details) | Evidence filter, redaction, quoted evidence in the report, approval before apply |
| Hallucinated merges | Non-destructive proposal, diff review, backups, provenance links, idempotent re-dream |
| Cost | Token budget, small first batch, cheaper model for the per-session pass |
| Concurrent writers | Lock with PID and TTL, single-writer rule |
| Approval card cannot show a long diff | Report file linked from the card; the Dreaming card type in the review queue carries only a short summary and the change list |

## 9. Next step

Phase 3 (nightly task) after the user has used `/dream` manually for a while.
