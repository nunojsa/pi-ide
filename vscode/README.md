# pi IDE Integration — VS Code Extension

Connects VS Code to the [pi coding agent](https://github.com/earendil-works/pi) so the LLM always knows which file and line range you're looking at.

This is the **IDE-side server** half of [pi-ide](../README.md).

## How it works

1. The extension starts a **Unix domain socket server** at `<workspace>/.pi/ide/vscode.sock`.
2. When pi connects (via the `/ide` command), it starts receiving real-time **context updates** as you navigate and select code. The IDE name is taken from the socket filename, so no handshake is exchanged.
3. Pi injects this context into the conversation so the model can decide whether to read the file — **no file content is sent automatically**.

## Build

```bash
npm install
npm run build      # bundles extension.ts + ../protocol.ts into out/extension.js
```

## Package

```bash
npm run package    # produces pi-ide-0.1.0.vsix
```

## Install the .vsix

```bash
code --install-extension pi-ide-0.1.0.vsix
```

## Develop

```bash
npm install
npm run watch
# Press F5 in VS Code to launch the Extension Development Host.
```

Type-check only:

```bash
npm run check
```

## Usage

1. Open a workspace.
2. The extension activates automatically and creates `.pi/ide/vscode.sock`.
3. In pi, run `/ide` to connect.
4. The status bar shows `pi: N connected` here, and the active file in pi's footer.

## Commands

| Command | Description |
|---------|-------------|
| `pi: Restart IDE Server` | Recreate the socket server (recovery from stale state) |
| `pi: Show Connection Status` | Show how many pi instances are connected |

