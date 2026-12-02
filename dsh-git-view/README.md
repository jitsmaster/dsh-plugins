# dsh-git-view

A **Git** tab in the DSH right sidebar. It shows the repository state of the folder a session works in. It never changes the repository itself (no stage, commit or checkout); the one write is saving an edited working-tree file from the diff editor (see *How it works*).

- Branch (or detached HEAD), upstream ahead/behind, stash count, and a `worktree` badge when the session works in a linked git worktree. Only the worktree the session actually works in is shown; there is no worktree or branch picker.
- Sections: conflicts (with merge / rebase / cherry-pick state), changes, staged changes, untracked files, commits on the branch vs the default base, and history.
- Diff viewer: the Monaco diff editor for one text file (side by side or inline, syntax colours, change navigation, editable for working-tree changes); word wrap, ignore whitespace, whole file, *View all* with a file list, image diffs (side by side, swipe, onion skin), binary and large-file placeholders use the built-in renderer.
- List or tree layout, file filter, auto-refresh while the tab is visible.
- No stage, unstage, commit, checkout or any other git write action. Edits are saved to the file in the worktree only.

## Install

```powershell
dsh plugin --profile web add "github:jitsmaster/dsh-plugins#path:/dsh-git-view"
```

From a local clone use a link so edits apply without reinstalling:

```powershell
dsh plugin --profile web add "link:D:/dev/ai/dsh-plugins/dsh-git-view"
```

Restart the DSH server, then refresh the browser. Open the right sidebar and pick **Git** from the guide page. The session's folder is known after its first message.

Server-side files (`index.js`, `git.js`, `gitpath.js`, `limiter.js`, `sessions.js`, `server.js`) need a server restart after edits; `lib/client.js` only needs a browser refresh.

## Configuration

Optional plugin config keys:

| Key | Default | Meaning |
| --- | --- | --- |
| `stateDir` | `$DSH_HOME/git-view` (`~/.dsh/git-view`) | Where `sessions.json` (session -> folder / worktree) is kept. An unusable directory is logged and sessions are simply not persisted; the plugin still loads. |
| `gitPath` | found on `PATH` | Absolute path of the git executable. Git is never resolved against a repository's folder, and if no absolute git is found the Git tab reports "git executable not found" instead of running a bare `git`. |

Git child processes receive only an allow-listed environment (`PATH`, `SystemRoot`, `HOME`/`USERPROFILE`, `APPDATA`, `TEMP`, `LANG`/`LC_*`, `ProgramData`, `ProgramFiles*`, plus the plugin's own `GIT_*` flags); other variables, such as tokens, are not forwarded.

## How it works

The host half records each session's cwd and the worktree its tool calls touch (`~/.dsh/git-view/`) and serves a small HTTP API on the Host web server under **`/git-view`** (same origin and port as the page, behind the Host's own Host/Origin check and cookie authentication). The browser, the Desktop app and the remote-access proxy all reach it the same way.

Routes: `/v1/snapshot`, `/v1/commit`, `/v1/diff`, `/v1/history`, `/v1/blob`, `/v1/sides`, `/v1/file` (all GET), `POST /v1/save`, and the static `/vendor/monaco-0.58.0/...` files. Everything but `POST /v1/save` is read-only, and the API accepts requests only from the DSH web origin.

### Diff editor (Monaco)

A single-file diff opens in the [Monaco](https://microsoft.github.io/monaco-editor/) diff editor, loaded lazily from the plugin's own vendored copy (no CDN, works offline). `GET /v1/sides` returns the two text sides and whether the file is editable; `GET /v1/file` returns the current working-tree text.

- **Editable scopes:** `unstaged`, `untracked` and `all`; the right (working-tree) side is the editor. `staged`, `commit` and `branch` diffs, and deleted files, are read-only and show a *Read-only* chip.
- **Navigation:** Next / Previous change buttons with a counter, and `F7` / `Shift+F7`.
- **Save:** `Ctrl+S` or the *Save* button posts the text to `POST /v1/save`. The file is written in place; nothing is staged. Line endings (LF or CRLF) and a UTF-8 BOM are kept.
- **Write limits:** an existing, git-known (tracked or untracked), regular UTF-8 text file inside the session's worktree, at most 2 MB (`MAX_EDIT_BYTES`). Symlinks, hard links, binary files, files that no longer exist and anything under `.git` are refused; the browser sends the session id and a repository-relative path, never an absolute one. The save request body is capped at 8 MB and saves are rate limited per session (HTTP 429 when busy).
- **Conflict flow:** every save carries the SHA-256 of the text the editor loaded. If the file changed on disk since, the server answers HTTP 409 with the current text instead of writing, and the editor shows a banner: **Overwrite** (save anyway), **Reload** (discard your edits, load the disk text) or **Keep editing**. The save itself is atomic (temp file then rename) and re-checks the file just before the swap.
- **Fallback:** *View all*, image diffs, binary, non-UTF-8 and over-2-MB files use the built-in renderer, as does any case where Monaco cannot load (the diff shows a note "Editor unavailable ..." above the built-in diff).

Monaco 0.58.0 (`min/vs` build, MIT) lives in `vendor/monaco-0.58.0/`. The large language-service workers (ts, css, html, json) are dropped, since the diff only needs syntax colours. To regenerate it (needs `npm` and `tar`): `node scripts/vendor-monaco.mjs`.

Loading the Monaco editor defines a global AMD `require` and `define` (`define.amd`) on the host page; a UMD script loaded after the first diff could notice it and register itself as an AMD module.

## DiffPanel: one file's diff for another plugin

The client module also exports `DiffPanel`, a React component that shows the diff of one file with the same viewer as the Git tab (Monaco editor, with the built-in renderer for images, binary and large files). The review queue embeds it in its right panel (`require("dsh-git-view/client")`, declared in its `dsh.client.external`). Since the Monaco change it is the same Monaco diff editor, with the same props.

| Prop | Default | Meaning |
| --- | --- | --- |
| `sessionId` | | The DSH session whose folder is diffed (required; with no `sessionId` or `path` it shows "No file selected"). |
| `path` | | Path of the file, as in the snapshot. |
| `scope` | `all` | `all` is `git diff HEAD` (staged and unstaged tracked files, not untracked ones); use `untracked` for an untracked file. |
| `status` | `M` | The file's status letter from the snapshot (`A`, `M`, `D`, ...). |
| `diffMode` | `split` | `split` (side by side) or `inline`. |
| `onBack` | no-op | Called by the diff's back button. |
| `onDirtyChange` | none | Optional. Called with `true` when the editor has unsaved edits and `false` when saved or discarded, so the host can ask before closing the panel or switching file. |

`DiffPanel` keeps its own view preferences (wrap, whitespace, whole file, mode) in component state: they are not persisted and do not touch the Git tab's saved preferences. It uses the same routes as the Git tab (`/git-view/v1/sides`, `/git-view/v1/diff`, and `POST /git-view/v1/save` for edits in the editable scopes). `GitTab` is unchanged.

## Limits

- Syntax colours and editing apply to the single-file Monaco diff only; *View all* uses the built-in renderer without colours.
- Saving edits one existing file. It cannot create, delete or rename files, and it refuses files over 2 MB, binary or non-UTF-8 files, links and anything outside the session's worktree.
- Monaco's language services (completion, validation) are off; only syntax colouring is used.
- There is no separate port. When git is overloaded the API answers HTTP 429 and the tab retries or says "busy, try again". If the plugin is not loaded the tab shows "Git service unreachable (...). Is dsh-git-view loaded? Restart DSH after installing it."
- Lists are capped at 1,000 changed files.

## Development

```powershell
cd dsh-git-view
npm test                      # node --test, no dependencies
node test/harness/serve.mjs   # UI harness on http://127.0.0.1:3090 with a demo repo; the real server is mounted at /git-view on the same origin
```

The harness (dev only, not shipped) takes esbuild from `require.resolve('esbuild')` if installed, otherwise from the DSH checkout's pnpm store; React and react-dom always default to hardcoded `D:/dev/DSH/node_modules/.pnpm/react@18.3.1…` paths, whose versions may have moved. Override with `--esbuild`, `--react`, `--react-dom`; a missing path stops with an error naming the flag.

## Pull request

The header shows `PR: <url>` for the checked-out branch when a pull request exists (open preferred, else the latest merged/closed one, with its state). It is looked up read-only through `gh pr list` (GitHub `origin`) or `az repos pr list` (Azure DevOps `origin`, simple org/project/repo names only), cached for a minute; no CLI, no login or no PR means nothing is shown. If a DSH session is titled `PR <number>`, a **PR session** button opens it (needs a DSH that provides `uiWorkspace`).
