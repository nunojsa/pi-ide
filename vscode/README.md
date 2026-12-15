# pi IDE Integration — VS Code Extension

Connects VS Code to the [pi coding agent](https://github.com/earendil-works/pi) so the LLM always knows which file and line range you're looking at, and lets you review pi's changes with inline comments.

This is the **IDE-side server** half of [pi-ide](../README.md).

## How it works

1. The extension starts a **Unix domain socket server** at `<workspace>/.pi/ide/vscode.sock`.
2. When pi connects (via the `/ide` command), it starts receiving real-time **context updates** as you navigate and select code. The IDE name is taken from the socket filename, so no handshake is exchanged.
3. Pi injects this context into the conversation so the model can decide whether to read the file — **no file content is sent automatically**.
4. When you run `/ide-review` in pi, the extension opens a review session here and sends your comments back.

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

Type-check and validate command ids:

```bash
npm run check
```

`npm run check` runs `tsc --noEmit` plus `check-commands.mjs`, which asserts that
every command id in `package.json` is registered in the sources and vice versa.
A mismatch there is invisible to the compiler and the bundler — it surfaces only
as *"command 'x' not found"* when a button is clicked.

## Usage

1. Open a workspace.
2. The extension activates automatically and creates `.pi/ide/vscode.sock`.
3. In pi, run `/ide` to connect.
4. The status bar shows `pi: N connected` here, and the active file in pi's footer.

## Reviewing pi's changes

Run `/ide-review` in pi (or `/ide-review <rev | A..B>` for commits). The
extension then:

1. Reveals the **Pi Review** panel in the activity bar, listing every file changed
   against HEAD with its comment count, or, for commits, one entry per commit
   with its files below.
2. Opens the first file's diff: working tree vs HEAD, or the commit vs its
   parent. Click any file in the panel to open its diff; added and deleted files
   diff against an empty side.
3. Lets you comment on any line of either side — hover the gutter and click the
   `+`, type, then **Post**.

Comments can be edited or deleted before you submit. Submitting sends them all to
pi along with the surrounding diff lines; cancelling discards them and unblocks
pi.

**Known limitation:** in the inline diff view (`"diffEditor.renderSideBySide":
false`), VS Code doesn't allow comments on the old side. That means you can't
comment on removed lines, or on deleted files at all. Switch to the side-by-side
view to comment on them.

## Commands

Command palette:

| Command | Description |
|---------|-------------|
| `pi: Restart IDE Server` | Recreate the socket server (recovery from stale state) |
| `pi: Show Connection Status` | Show how many pi instances are connected |
| `pi: Submit Review Feedback` | Send the current review's comments to pi (only while a review is open) |
| `pi: Cancel Review` | Discard the review and unblock pi (only while a review is open) |

Submit and Cancel are also the two buttons in the **Pi Review** panel title bar.

