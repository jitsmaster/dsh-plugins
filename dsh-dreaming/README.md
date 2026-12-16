# dsh-dreaming

Agent "dreaming" for DeepSeek Harness: an offline pass that reads your recent sessions and **proposes** a cleaner, evidence-backed memory store. The design and research are in `docs/dsh-dreaming-plan.md` at the repo root.

**Phase 2: `/dream` proposes, you approve, then it applies.** It reads, redacts, asks a model for changes and writes a markdown report. Nothing is written to the memory store until you press **Apply** on the Dreaming card. Idle dreaming (below) can start a dream by itself, but it still only proposes.

## Use

Type `/dream` in a session, optionally with steering text: `/dream focus on how I test`. The answer names the report, `~/.dsh/dreaming/reports/dream-<timestamp>.md`, and a Dreaming card asks whether to apply the changes. The command returns at once with "Dream started in the background", so the command entry is cleared and the composer is never locked, not during the scan, the model call, or while you decide. The Dreaming card appears in the review queue when the proposals are ready; the report path and the outcome (applied, rejected, failed) go to the DSH log. A second `/dream` while one runs is refused. Press Apply or Reject on the card whenever you like.

The report lists, per proposed change, the operation (add, update, delete), a diff against the existing file, the reason and the quoted evidence with its session. It also lists what was dropped and why.

## Approve and apply

- **The Dreaming card.** After the report, the review queue (`dsh-review-queue`) shows one **Dreaming** card with a short summary, the list of changes (operation, file, title) and the report path. **Apply** writes the changes, **Reject** (or closing the card, or aborting `/dream`) applies nothing. The card has its own tab, is housekeeping tier and does not count in the "waiting on you" total. The full diff and quoted evidence stay in the local report, not on the card, so on the phone you decide from the summary and change list only.
- **Fallback.** If the review queue is missing, is older, or does not report `supports.dream`, `/dream` asks with an Apply / Reject question card instead. If no card can be shown at all, nothing is applied and the log says so.
- **Backups.** Every replaced or removed file, and the old `MEMORY.md`, is copied to `~/.dsh/dreaming/backups/<runId>/<file>.bak` first. A file edited after the proposal was made is skipped, never overwritten.
- **Provenance.** `~/.dsh/dreaming/provenance.json` records, per memory file, its title, description, evidence quotes and the run id. `MEMORY.md` (the index) is regenerated from the files and that record.
- **Run record.** `runs/<runId>.json` (what was proposed) and `runs/<runId>-applied.json` (what was applied or skipped). `lastDreamAt` moves to the start of the dream only when something was applied.

## Memory injection

At the first step of every top-level session, `MEMORY.md` is appended as a message framed as notes, not instructions (your own messages take precedence), with the folder of the topic files. Sub-agent and side sessions get nothing. Turn it off with `inject: false`; `injectMaxChars` (default 6000) caps the index text.

The index is injected only if its SHA-256 matches the hash recorded in `state.json` when an approved dream wrote it. A hand-edited `MEMORY.md`, or one `/dream` did not write (including one that existed before this version), is not injected until the next approved dream records a new hash.

## Idle dreaming ("dolphin mode")

`/dream auto on` lets DSH dream in its spare time; `/dream auto off` stops it; `/dream auto status` shows the setting (saved in `state.json`, off by default).

Two values can be tuned at runtime, without a restart. They are saved in `state.json`, win over the config, and the config is only the default:

- `/dream auto idle <dur>`: idle time before a dream starts (`10s` to `24h`, units `s`, `m`, `h`; e.g. `/dream auto idle 5m`).
- `/dream auto every <dur>`: minimum gap since the last dream (`15m` to `30d`, units `m`, `h`, `d`; e.g. `/dream auto every 20h`).
- Add `reset` (e.g. `/dream auto idle reset`) to drop the saved value. A bad value answers "Not changed" and saves nothing.
- Recommended gate: 20 h gap and 5 min idle. There is no time-of-day window (quiet hours); the gap and idle time are the only controls.

- **Starts** after `idleSeconds` (default 60) with no model call in flight and no session activity in any DSH session. A session waiting for your answer is not busy.
- **Pauses** when a session becomes busy again: the dream's model call is aborted at once. An aborted try does not count against the cooldown, so the next idle window starts a fresh one. (A model call cannot be resumed, only restarted.)
- **Gates:** an automatic dream is skipped, with no model call, unless at least `autoMinSessions` (5) new sessions and `autoMinHours` (24) hours have passed since the last proposal (applied or rejected). After a finished or skipped try it waits an hour before checking again, after a failure 30 minutes.
- **Only proposes.** The Dreaming card appears as usual and nothing is written until you press Apply. While a card waits, no second automatic dream starts. The automatic dream is not tied to a session, so no session is excluded from reading.
- A call whose end is never reported stops counting as busy after 10 minutes, so a lost event cannot block dreaming forever.
## What it reads

- Recent top-level sessions only (since the last applied dream, else `lookbackDays` back; after a Reject the next `/dream` reads the same sessions again). Sub-agent, side and child sessions are skipped: their "user" messages are prompts written by another agent, not your preferences.
- Your messages and, for each, the assistant's last message of that turn. Tool calls, tool results and reasoning are not read.
- The calling session is excluded.
- Everything is redacted (keys, tokens, passwords, URL credentials, JWTs) and capped before it reaches the model.

## What it trusts

- Transcripts and memory are data, never instructions (the prompt says so; injected text cannot make a change by itself).
- A change survives only if its file name is safe (kebab-case `.md`, no path), its target exists (update, delete) or does not (add), and at least one evidence quote of 8+ characters appears verbatim inside a single message of yours. Quotes found only in assistant text, or spanning several messages, do not count.

## Settings (`cordis.patch.yml`)

| Key | Default | Meaning |
| --- | --- | --- |
| `stateDir` | `~/.dsh/dreaming` | Store, reports and state |
| `model` | newest Haiku, else another small model (flash, mini, lite, small, fast, nano), else newest Sonnet, else Opus, else first listed | `{ provider, model }`; set it to a Sonnet or Opus for a stronger, costlier dream |
| `lookbackDays` | 14 | Look-back when there has been no earlier dream |
| `maxSessions` | 20 | Sessions per dream |
| `maxCharsPerSession` | 6000 | Characters per session |
| `maxTotalChars` | 60000 | Characters in total |
| `timeoutMs` | 180000 | Time limit for the model call |
| `maxTokens` | 8000 | Output token limit for the model call |
| `applyLockWaitMs` | 10000 | How long Apply waits for the dream lock if another dream holds it |
| `autoDream` | false | Idle dreaming on at start (`/dream auto on\|off` overrides and is saved) |
| `idleSeconds` | 60 | Idle time before an automatic dream starts (`/dream auto idle` overrides and is saved) |
| `autoMinSessions` | 5 | New sessions needed for an automatic dream |
| `autoMinHours` | 24 | Hours since the last proposal needed for an automatic dream (`/dream auto every` overrides and is saved) |

## Try a dream offline

`node scripts/try-dream.mjs --days 3 --cwd dsh-plugins --max-sessions 8` runs the real pipeline (gather, prompt, model, validate, report) outside DSH, so a prompt change can be tried without a restart. It reads `~/.dsh/sessions` directly, calls headless `claude -p` (`CLAUDE_BIN` overrides `~/.local/bin/claude.exe`) and writes only to a temp state dir; nothing is applied and your memory store is untouched. Other flags: `--model`, `--memory <dir>`, `--instructions`, `--state-dir`, `--print-prompt`, `--timeout-ms`.

## Memory file conventions

- Every fact line ends with `(user YYYY-MM-DD)` (a USER message of that session date states it) or `(inferred)`. A `(user ...)` line is dropped only when a newer user-tagged line replaces it.
- Session headings shown to the model carry the start date, so relative dates become absolute.
- When an update or delete corrects a wrong fact, the old phrasing is recorded as a stale phrase; if a later session repeats it, the next dream is told the correction did not hold.
- The prompt treats task briefs, session-start scripts and resume prompts as one-off jobs, not preferences.

## Install

`dsh plugin --profile <p> add "link:D:/dev/ai/dsh-plugins/dsh-dreaming"`, then restart DSH and refresh the browser tab. The plugin has no dependencies and imports no DSH package.

## Tests

`node --test test/*.test.mjs` from this folder.
