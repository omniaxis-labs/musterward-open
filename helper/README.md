# mw-push

`mw-push` notes what your coding agents are working on and shows it in one place.

It needs Node.js 24 or later and has no other dependencies. It is not on npm yet: run it from a clone, writing `node helper/bin/mw-push` from the top of the repository wherever this page says `mw-push`. The hooks then name that clone by its full path, so keep it where it is, or run `hooks install` again after moving it.

It works with these coding tools. [Adding a coding tool](#adding-a-coding-tool) says what another one takes.

| Tool | Hooks go in | Session start | Turn end | Session end | Pause and questions |
|---|---|:---:|:---:|:---:|:---:|
| Claude Code | `~/.claude/settings.json` | ✓ | ✓ | ✓ | ✓ |
| Codex | `~/.codex/hooks.json`, `~/.codex/config.toml` | | ✓ | | ✓ |
| Grok Build (formerly Cursor) | `~/.cursor/hooks.json` | ✓ | ✓ | ✓ | |
| Antigravity | `~/.gemini/config/hooks.json` | ✓ | ✓ | | |

Antigravity has no hook for the end of a session. The hooks for Grok Build and Antigravity do not carry a pause set in a workspace. Grok Build also runs the hooks in Claude Code's settings unless you turn that off in its settings, the pause check among them; the helper sees which tool it was, and sends a turn once when both sets run. The computer's page in a workspace lists only Claude Code and Codex for now. With several folders open in one window, the first one is the session's.

## On one computer, with no account

```bash
mw-push hooks install   # asks first, and lists exactly what it will change
mw-push board
```

Each coding session on a branch of its own becomes a line on the board. Sessions on `main`, `master` or `trunk`, or outside a git repository, are **not shown**: the branch is what names a piece of work. The line says where it is, its stage and status, when it was last active and its latest note. Agents and people add stage and notes with:

```bash
mw-push send --stage testing --status on_track --note "Search results page works"
```

### More than one account

The board is kept by repository and branch, not by who is signed in to the coding tool. Sign out of one account and into another, and the same line carries on. The helper does not read which account you are signed in to.

If you give each account a settings folder of its own (`CLAUDE_CONFIG_DIR` for Claude Code, `CODEX_HOME` for Codex), the tool reads its hooks only from that folder, so name each one:

```bash
mw-push hooks install --tool claude-code --folder ~/.claude-work
```

The hooks go into that folder and into the usual one. The folder's path is kept, so its name is too: choose one you don't mind seeing in the helper's own files and activity log. A later `hooks install` updates it and `hooks remove` cleans it. Run in a terminal where that setting is already on, `hooks install` finds the folder itself.

Until you connect, **nothing leaves your computer**. Updates are kept in `~/.musterward/journal`, readable by you only. Each month is removed once all of it is over 90 days old, when a session starts, and the whole is kept to about 10 MB. They hold the repository, branch, title, stage, status and note: never code, diffs, prompts or transcripts. Text that looks like a secret is refused.

| Command | What it does |
|---|---|
| `mw-push board [--repo <name>] [--all] [--json] [--plain]` | Shows the board. `--all` adds work finished over a week ago. |
| `mw-push local` | Says whether updates are being kept, and where. |
| `mw-push local off`, `mw-push local on` | Stops and starts keeping updates. |
| `mw-push local clear` | Deletes what was kept, after asking. |
| `mw-push activity` | Lists every file the helper changed and every request it made. |
| `mw-push hooks remove` | Takes the hooks out again. |

`mw-push --help` lists the rest. Before the helper changes a settings file it keeps a copy in `~/.musterward/backups`; these are never removed for you, so delete them when you no longer want them. After you upgrade Node.js, run `mw-push hooks install` again: the hooks name the Node.js they were installed with.

## With a workspace

`mw-push connect <CODE>` links this computer to a Musterward workspace. From then on, new updates go there. What the local board already holds is not sent: it stays on this computer until you clear it (`mw-push local clear`) or it ages out: with the hooks on, old months go when a session starts.

## With your own receiver

The [reference receiver](../receiver/README.md) shows updates from the computers you list. Make a key, and add the public key it prints to the receiver's `keys.json` under a name of your choice:

```bash
mw-push init --store file
```

Then say where to send, and which name the key has there:

```bash
export MW_INGEST_ORIGIN=http://127.0.0.1:8080 MW_KEY_ID=my-laptop
mw-push send --workstream search-page --stage testing --status on_track --note "Search results page works"
```

On a computer already connected somewhere else, also set `MW_KEY_LABEL` to the label of the key to sign with: a saved key is never used for another address unless you name it.

Plain HTTP is accepted only for the same computer. Every request is signed; the [protocol](../protocol/README.md) says how. The receiver takes updates and shows them. It does not pause an agent or carry an answer back to it: without an answer, `mw-push check` lets the agent carry on.

## Adding a coding tool

A tool can be added when it can run a command at some of these moments: a session starts, a turn ends, a session ends. The commands are already there; what a new tool needs is a way to call them. These are the places that know a tool by name:

| File | What to add |
|---|---|
| `src/tools.ts` | Its name, the files it keeps its hooks and its instructions for the agent in, and how to find it: its folders in the home directory and its programs on the `PATH`. |
| `src/event.ts` | The tool's name in `TOOLS`. |
| `src/hooks.ts` | A plan in `PLANS`: which hook runs which command, and why, in the words the person is asked to agree to. `isFlat` and `section` say how its file holds them. A tool whose settings are not JSON needs its own way to add and remove its lines, as Codex's `notify` line has. |
| `src/session.ts` | `parseHookInput` takes the session's id and folder from the JSON on the hook's standard input. Add the tool's names for them if they are new. The folder is used for git only and is never sent. |

The smallest useful plan is three commands:

```bash
mw-push session start --tool <tool>
mw-push session turn --tool <tool>
mw-push session end --tool <tool>
```

The branch comes from git in the hook's folder, or in the folder the hook's input names. A problem with these commands is exit code 1, never 2, which some tools read as "block". Run them in the background if the tool allows it.

Questions to the owner (`src/question-hooks.ts`) are separate and can come later.

The name also has to be in the [protocol](../protocol/README.md)'s list of tools and the [receiver](../receiver/README.md)'s schema, or the receiver refuses the event. Please open an issue before you start, so the name can be settled first.

**Tests.** Follow `test/session.test.ts` for the hooks and the commands they run, `test/hook-input.test.ts` for the input, and `test/connect.test.ts` for finding the tool, and for installing and removing its hooks without touching anything else in the file. Every test uses a home folder of its own, never yours.

```bash
npm install
npm test
npm run typecheck
```

## License

The [PolyForm Shield License 1.0.0](LICENSE): free for yourself and inside your organization, but not for a product that competes with ours. The [main README](../README.md#license) says more.
