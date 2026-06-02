# pi-ide

IDE integration for the [pi coding agent](https://github.com/earendil-works/pi).

Connects pi to a running editor so the LLM knows which file and line range you're
looking at. Pi does **not** read file contents automatically — it only learns the
file path and optional selection range, then decides whether to call `read` based
on your prompt.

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
  - debounced `context` messages with active file and selection.
- pi injects an `[IDE Context]` message before each agent turn so the model sees
  the active file and can call `read` if relevant.

The wire format is newline-delimited JSON; see [`protocol.ts`](protocol.ts).

