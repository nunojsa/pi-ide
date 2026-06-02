/**
 * pi IDE Integration — VS Code Extension
 *
 * Creates a Unix domain socket server inside the workspace's `.pi/ide/`
 * directory.  When pi connects it receives:
 *
 *   - Debounced `context` messages whenever the active editor or text
 *     selection changes. The IDE name is derived from the socket filename;
 *     no in-band handshake is required.
 *
 * The server accepts multiple simultaneous pi connections (the user may
 * restart pi while the IDE stays open).
 */

import * as vscode from "vscode";
import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  IDE_SOCK_DIR,
  type IdeContext,
} from "../protocol.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEBOUNCE_MS = 200;

/** Socket basename: `.pi/ide/<IDE_NAME>.sock`. Pi derives the IDE name it
 *  shows in `/ide` from this filename — there is no in-band handshake. */
const IDE_NAME = "vscode";

// ---------------------------------------------------------------------------
// Server state
// ---------------------------------------------------------------------------

let server: net.Server | null = null;
const clients: Set<net.Socket> = new Set();
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let statusBarItem: vscode.StatusBarItem | null = null;

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

export function activate(context: vscode.ExtensionContext) {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    // No workspace open — nothing to do.
    return;
  }

  const sockDir = path.join(workspaceRoot, ".pi", IDE_SOCK_DIR);
  const sockPath = path.join(sockDir, `${IDE_NAME}.sock`);

  // Status bar
  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  statusBarItem.command = "pi-ide.status";
  updateStatusBar(0);
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Start socket server
  startServer(sockDir, sockPath);

  // Editor events → debounced context push
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => pushContextDebounced()),
    vscode.window.onDidChangeTextEditorSelection(() =>
      pushContextDebounced(),
    ),
  );

  // Commands
  context.subscriptions.push(
    vscode.commands.registerCommand("pi-ide.restart", () => {
      stopServer(sockPath);
      startServer(sockDir, sockPath);
      vscode.window.showInformationMessage("pi IDE server restarted");
    }),
    vscode.commands.registerCommand("pi-ide.status", () => {
      const n = clients.size;
      vscode.window.showInformationMessage(
        n === 0
          ? "pi IDE: no pi instances connected"
          : `pi IDE: ${n} pi instance(s) connected`,
      );
    }),
  );

  // Cleanup on deactivate
  context.subscriptions.push({
    dispose: () => stopServer(sockPath),
  });
}

export function deactivate() {
  // VS Code calls dispose on subscriptions which triggers stopServer via
  // the disposable registered above.
}

// ---------------------------------------------------------------------------
// Workspace helpers
// ---------------------------------------------------------------------------

function getWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

function updateStatusBar(clientCount: number): void {
  if (!statusBarItem) return;
  if (clientCount === 0) {
    statusBarItem.text = "$(plug) pi: waiting";
    statusBarItem.tooltip = "pi IDE Integration — no pi connected";
  } else {
    statusBarItem.text = `$(plug) pi: ${clientCount} connected`;
    statusBarItem.tooltip = `pi IDE Integration — ${clientCount} pi instance(s)`;
  }
}

// ---------------------------------------------------------------------------
// Socket server
// ---------------------------------------------------------------------------

function startServer(sockDir: string, sockPath: string): void {
  // Ensure `.pi/ide/` directory exists.
  fs.mkdirSync(sockDir, { recursive: true });

  // Remove stale socket file from a previous crash.
  try {
    fs.unlinkSync(sockPath);
  } catch {
    /* file didn't exist */
  }

  server = net.createServer((client) => {
    clients.add(client);
    updateStatusBar(clients.size);

    // Send current context immediately so pi knows what's open right now.
    const ctx = buildContext();
    if (ctx) {
      client.write(JSON.stringify(ctx) + "\n");
    }

    client.on("close", () => {
      clients.delete(client);
      updateStatusBar(clients.size);
    });

    client.on("error", () => {
      clients.delete(client);
      updateStatusBar(clients.size);
    });
  });

  server.on("listening", () => {
    // Restrict permissions — only the owner can connect.
    try {
      fs.chmodSync(sockPath, 0o600);
    } catch {
      /* best-effort */
    }
  });

  server.on("error", (err) => {
    vscode.window.showErrorMessage(`pi IDE server error: ${err.message}`);
  });

  server.listen(sockPath);
}

function stopServer(sockPath: string): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  for (const client of clients) {
    client.destroy();
  }
  clients.clear();
  updateStatusBar(0);
  server?.close();
  server = null;
  try {
    fs.unlinkSync(sockPath);
  } catch {
    /* already gone */
  }
}

// ---------------------------------------------------------------------------
// Context push
// ---------------------------------------------------------------------------

function pushContextDebounced(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    const ctx = buildContext();
    if (!ctx) return;
    const msg = JSON.stringify(ctx) + "\n";
    for (const client of clients) {
      try {
        client.write(msg);
      } catch {
        /* client gone — will clean up on 'close' */
      }
    }
  }, DEBOUNCE_MS);
}

function buildContext(): IdeContext | null {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    // No file focused (welcome tab, settings, etc.).
    return { type: "context" };
  }

  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) return null;

  const filePath = path.relative(workspaceRoot, editor.document.uri.fsPath);

  // Skip files outside the workspace (e.g. extension settings, global files).
  if (filePath.startsWith("..") || path.isAbsolute(filePath)) {
    return { type: "context" };
  }

  const ctx: IdeContext = {
    type: "context",
    file: filePath,
  };

  const sel = editor.selection;
  if (!sel.isEmpty) {
    ctx.startLine = sel.start.line + 1; // VS Code is 0-indexed
    ctx.endLine = sel.end.line + 1;
  }

  return ctx;
}
