# dsh-dreaming

Agent "dreaming" for DeepSeek Harness: an offline pass that reads your recent sessions and **proposes** a cleaner, evidence-backed memory store. The design and research are in `docs/dsh-dreaming-plan.md` at the repo root.

**Phase 2: `/dream` proposes, you approve, then it applies.** It reads, redacts, asks a model for changes and writes a markdown report. Nothing is written to the memory store until you press **Apply** on the Dreaming card. A nightly schedule comes in a later phase.

## Use

Type `/dream` in a session, optionally with steering text: `/dream focus on how I test`. The answer names the report, `~/.dsh/dreaming/reports/dream-<timestamp>.md`, and a card asks whether to apply the changes.

The report lists, per proposed change, the operation (add, update, delete), a diff against the existing file, the reason and the quoted evidence with its session. It also lists what was dropped and why.

## Approve and apply

- **The Dreaming card.** After the report, the review queue (`dsh-review-queue`) shows one **Dreaming** card with a short summary, the list of changes (operation, file, title) and the report path. **Apply** writes the changes, **Reject** (or closing the card, or aborting `/dream`) applies nothing. The card has its own tab, is housekeeping tier and does not count in the "waiting on you" total. The full diff and quoted evidence stay in the report, not on the card.
- **Fallback.** If the review queue is missing, is older, or does not report `supports.dream`, `/dream` asks with an Apply / Reject question card instead. If no card can be shown at all, nothing is applied and the answer says so.
- **Backups.** Every replaced or removed file, and the old `MEMORY.md`, is copied to `~/.dsh/dreaming/backups/<runId>/<file>.bak` first. A file edited after the proposal was made is skipped, never overwritten.
- **Provenance.** `~/.dsh/dreaming/provenance.json` records, per memory file, its title, description, evidence quotes and the run id. `MEMORY.md` (the index) is regenerated from the files and that record.
- **Run record.** `runs/<runId>.json` (what was proposed) and `runs/<runId>-applied.json` (what was applied or skipped). `lastDreamAt` moves to the start of the dream only when something was applied.

## Memory injection

At the first step of every top-level session, `MEMORY.md` is appended as a message framed as notes, not instructions (your own messages take precedence), with the folder of the topic files. Sub-agent and side sessions get nothing. Turn it off with `inject: false`; `injectMaxChars` (default 6000) caps the index text.

## What it reads

- Recent top-level sessions only (since the last dry run, else `lookbackDays` back). Sub-agent, side and child sessions are skipped: their "user" messages are prompts written by another agent, not your preferences.
- Your messages and, for each, the assistant's last message of that turn. Tool calls, tool results and reasoning are not read.
- The calling session is excluded.
- Everything is redacted (keys, tokens, passwords) and capped before it reaches the model.

## What it trusts

- Transcripts and memory are data, never instructions (the prompt says so; injected text cannot make a change by itself).
- A change survives only if its file name is safe (kebab-case `.md`, no path), its target exists (update, delete) or does not (add), and at least one evidence quote of 8+ characters appears verbatim in the text the model was shown.

## Settings (`cordis.patch.yml`)

| Key | Default | Meaning |
| --- | --- | --- |
| `stateDir` | `~/.dsh/dreaming` | Store, reports and state |
| `model` | newest Sonnet, else Opus, else first listed | `{ provider, model }` |
| `lookbackDays` | 14 | Look-back when there has been no earlier dream |
| `maxSessions` | 20 | Sessions per dream |
| `maxCharsPerSession` | 6000 | Characters per session |
| `maxTotalChars` | 60000 | Characters in total |

## Install

`dsh plugin --profile <p> add "link:D:/dev/ai/dsh-plugins/dsh-dreaming"`, then restart DSH and refresh the browser tab. The plugin has no dependencies and imports no DSH package.

## Tests

`node --test test/*.test.mjs` from this folder.
