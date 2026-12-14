# dsh-dreaming

Agent "dreaming" for DeepSeek Harness: an offline pass that reads your recent sessions and **proposes** a cleaner, evidence-backed memory store. The design and research are in `docs/dsh-dreaming-plan.md` at the repo root.

**Phase 1 (this release): `/dream` is a dry run.** It reads, redacts, asks a model for changes and writes a markdown report. It applies nothing: no memory file is created, changed or deleted. Applying (an Apply / Reject card), the first-step memory injection and a nightly schedule come in later phases.

## Use

Type `/dream` in a session, optionally with steering text: `/dream focus on how I test`. The answer names the report, `~/.dsh/dreaming/reports/dream-<timestamp>.md`.

The report lists, per proposed change, the operation (add, update, delete), a diff against the existing file, the reason and the quoted evidence with its session. It also lists what was dropped and why.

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
