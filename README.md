# pi-ide

IDE integration for the [pi coding agent](https://github.com/earendil-works/pi).

Connects pi to a running editor so the LLM knows which file and line range you're
looking at. Pi does **not** read file contents automatically — it only learns the
file path and optional selection range, then decides whether to call `read` based
on your prompt.

It also lets you **review pi's changes in the editor** and send your inline
comments back as feedback.

## Disclaimer

This is vibe coded. It was written by an LLM, with light steering, because I
wanted the feature to exist — not because I wanted to maintain a project. It
works for me; that is the entire quality bar.

## Installing the pi-side extension

### Remote

```bash
pi install git:https://github.com/nunojsa/pi-ide
```

### Local development

```bash
pi install /path/to/pi-ide
```

### Try without installing

```bash
pi -e /path/to/pi-ide
```

## Installing the VS Code extension

See [`vscode/README.md`](vscode/README.md) for build, package, and install
instructions.

## Commands

| Command | Description |
|---------|-------------|
| `/ide` | Scan for running IDEs and connect (or disconnect) |
| `/ide-review [rev \| A..B]` | Review the current changes, or the given commit(s) one by one, in the connected IDE |

## Code review

`/ide-review` turns the editor into the review surface for pi's work:

1. Pi lists what to review and asks the IDE to open a review over it:
   - no argument: the files changed against HEAD, staged and unstaged;
   - `rev`: that one commit;
   - `A..B` (e.g. `HEAD~3..`): every commit in the range, oldest first. Merge
     commits are skipped with a warning.
2. The IDE shows a **Pi Review** panel with those files, grouped under each
   commit when reviewing commits, and opens the first one's diff. Comment on any
   line, on either side of the diff.
3. **Submit** sends your comments back to pi, which turns them into a feedback
   message and starts a turn. **Cancel** returns nothing and pi carries on.

Reviewing commits one by one keeps each diff small: when an agent has done a lot
of work, ask it to commit in logical chunks, then review `/ide-review <base>..`.
Comments are grouped per commit in the feedback, and pi is asked to fix each one
in the commit it was made on.

Each comment travels with the few lines of diff around it, captured at review
time, so the model sees what you saw even if the file changes later. Pi is
instructed to present a plan before acting on the feedback, and to push back on
comments it disagrees with.

## How it works

```text
┌──────────────────────┐          Unix socket          ┌──────────────────────┐
│  VS Code / IDE       │    .pi/ide/<ide>.sock         │       pi             │
│  (socket server)     │◄─────────────────────────────►│  (socket client)     │
└──────────────────────┘                               └──────────────────────┘
```

- The IDE creates `<workspace>/.pi/ide/<ide>.sock`.
- pi discovers it via `/ide` and connects. The IDE name comes from the socket
  filename, so there is no in-band handshake. Pi then receives:
  - debounced `context` messages with active file and selection,
  - a `reviewResult` message when a review is submitted or cancelled.
- pi injects an `[IDE Context]` message before each agent turn so the model sees
  the active file and can call `read` if relevant.
- `/ide-review` sends a `review` request the other way, listing the changesets
  (working tree or commits) and their files.

The wire format is newline-delimited JSON; see [`protocol.ts`](protocol.ts).

