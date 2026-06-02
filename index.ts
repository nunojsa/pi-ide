/**
 * IDE Integration Extension for pi
 *
 * Connects pi to a running IDE (VS Code) so the LLM knows
 * which file and line range the user is looking at.  Pi does NOT read file
 * contents automatically — it only learns the file path and optional
 * selection range, then decides whether to `read` based on the user's prompt.
 *
 * Usage:
 *   /ide – scan for running IDEs and connect
 *
 * The extension injects an [IDE Context] message into the conversation via
 * the `before_agent_start` event so the model can decide whether to read the
 * file.
 */

import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { Container, type SettingItem, SettingsList } from "@earendil-works/pi-tui";
import type { IdeContext, IdeMessage } from "./protocol.ts";
import { IDE_SOCK_DIR } from "./protocol.ts";

// ---------------------------------------------------------------------------
// IdeConnection — one live connection to an IDE socket
// ---------------------------------------------------------------------------

type LostReason = "peer-close" | "overflow";

class IdeConnection {
  /** Maximum bytes buffered while waiting for a newline. ~10× a worst-case
   *  context message; anything larger means a misbehaving peer. */
  private static readonly MAX_BUFFER = 64 * 1024;

  /** IDE display name, derived from the socket filename. */
  readonly ide: string;

  latestContext: IdeContext | null = null;

  private readonly socket: net.Socket;
  private recvBuffer = "";
  private connected = false;
  private disposed = false;

  constructor(
    sockPath: string,
    /** Called when latestContext changes (for status bar redraw). */
    private readonly onUpdate: () => void,
    /** Called on peer-initiated close or protocol failure. Not invoked when
     *  the user tears the connection down via {@link dispose}. */
    private readonly onLost: (ide: string, reason: LostReason) => void,
  ) {
    this.ide = path.basename(sockPath, ".sock");
    this.socket = net.createConnection(sockPath);
  }

  /** Resolves once the underlying socket is connected. */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.on("connect", () => {
        this.connected = true;
        resolve();
      });
      this.socket.on("data", (chunk: Buffer) => this.onData(chunk));
      this.socket.on("close", () => {
        if (this.disposed) return;
        this.disposed = true;
        this.onLost(this.ide, "peer-close");
      });
      this.socket.on("error", (err) => {
        // Pre-connect errors reject the promise. Post-connect errors are
        // followed by a 'close' event which handles cleanup.
        if (!this.connected && !this.disposed) {
          this.disposed = true;
          reject(err);
        }
      });
    });
  }

  /** User-initiated teardown. Silent — does not invoke onLost. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.socket.removeAllListeners();
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    this.recvBuffer += chunk.toString("utf8");
    if (this.recvBuffer.length > IdeConnection.MAX_BUFFER) {
      this.disposed = true;
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.onLost(this.ide, "overflow");
      return;
    }
    let nl: number;
    while ((nl = this.recvBuffer.indexOf("\n")) !== -1) {
      const line = this.recvBuffer.slice(0, nl).trim();
      this.recvBuffer = this.recvBuffer.slice(nl + 1);
      if (line) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let msg: IdeMessage;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      if (err instanceof SyntaxError) return; // malformed JSON — skip
      throw err;
    }
    switch (msg.type) {
      case "context":
        this.latestContext = msg;
        this.onUpdate();
        break;
      // Unknown opcodes are ignored for forward compatibility.
    }
  }
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let active: IdeConnection | null = null;

/** Stored so socket data handlers can update the status bar. */
let currentCtx: ExtensionContext | undefined;

// ---------------------------------------------------------------------------
// Settings (persisted to ~/.pi/agent/ide.json)
// ---------------------------------------------------------------------------

interface IdeSettings {
  autoConnect: boolean;
}

const DEFAULT_SETTINGS: IdeSettings = {
  autoConnect: false,
};

const SETTINGS_PATH = path.join(os.homedir(), ".pi", "agent", "ide.json");

function loadSettings(): IdeSettings {
  try {
    const raw = fs.readFileSync(SETTINGS_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings: IdeSettings): void {
  const dir = path.dirname(SETTINGS_PATH);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Socket discovery
// ---------------------------------------------------------------------------

function sockDir(cwd: string): string {
  return path.join(cwd, ".pi", IDE_SOCK_DIR);
}

/** List absolute paths of all `*.sock` files inside `.pi/ide/`. */
function listSockFiles(cwd: string): string[] {
  const dir = sockDir(cwd);
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".sock"))
      .map((f) => path.join(dir, f));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

/**
 * Test whether a Unix socket is alive (something is listening).
 * Returns `true` if we can connect within 500 ms.
 */
async function isSocketAlive(sockPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      s.destroy();
      resolve(false);
    }, 500);
    s.on("connect", () => {
      clearTimeout(timer);
      s.destroy();
      resolve(true);
    });
    s.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

async function findLiveSockets(cwd: string): Promise<{ name: string; path: string }[]> {
  const socks = listSockFiles(cwd);
  const live: { name: string; path: string }[] = [];
  for (const sp of socks) {
    if (await isSocketAlive(sp)) {
      live.push({ name: path.basename(sp, ".sock"), path: sp });
    }
  }
  return live;
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

function updateStatus(): void {
  if (!currentCtx) return;
  const theme = currentCtx.ui.theme;

  if (!active) {
    currentCtx.ui.setStatus("ide", undefined);
    return;
  }

  let text = theme.fg("accent", active.ide);
  const c = active.latestContext;
  if (c?.file) {
    text += theme.fg("dim", " | ") + theme.fg("dim", c.file);
    if (c.startLine != null && c.endLine != null) {
      text += theme.fg("dim", ":") + theme.fg("dim", `${c.startLine}-${c.endLine}`);
    }
  }

  currentCtx.ui.setStatus("ide", text);
}

// ---------------------------------------------------------------------------
// Connection management
// ---------------------------------------------------------------------------

function disconnect(): void {
  active?.dispose();
  active = null;
  updateStatus();
}

async function connectTo(sockPath: string): Promise<void> {
  disconnect();
  const conn: IdeConnection = new IdeConnection(
    sockPath,
    updateStatus,
    (ide, reason) => {
      if (active !== conn) return; // already replaced
      active = null;
      updateStatus();
      if (reason === "peer-close") {
        currentCtx?.ui.notify(`Disconnected from ${ide}`, "warning");
      } else {
        currentCtx?.ui.notify(
          `IDE ${ide} sent malformed data; disconnected`,
          "error",
        );
      }
    },
  );
  active = conn;
  try {
    await conn.connect();
  } catch (err) {
    if (active === conn) {
      active = null;
      updateStatus();
    }
    throw err;
  }
}

async function autoConnect(cwd: string): Promise<void> {
  if (active) return;
  let live: { name: string; path: string }[];
  try {
    live = await findLiveSockets(cwd);
  } catch {
    // Silent at startup — user can /ide manually to see the real error.
    return;
  }
  if (live.length === 0) return;
  // Connect to the first live socket silently.
  try {
    await connectTo(live[0].path);
  } catch {
    // Silent failure — we can always /ide manually.
  }
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function ide(pi: ExtensionAPI) {

  let settings = loadSettings();

  // -------------------------------------------------------------------
  // --ide-auto-connect flag (overrides settings for this invocation)
  // -------------------------------------------------------------------

  pi.registerFlag("ide-auto-connect", {
    description: "Auto-connect to a running IDE on startup",
    type: "boolean",
    default: false,
  });

  // -------------------------------------------------------------------
  // /ide-settings command
  // -------------------------------------------------------------------

  pi.registerCommand("ide-settings", {
    description: "Configure IDE integration settings",
    handler: async (_args, ctx) => {
      // Reload in case the file was edited externally.
      settings = loadSettings();

      await ctx.ui.custom((_tui, theme, _kb, done) => {
        const items: SettingItem[] = [
          {
            id: "autoConnect",
            label: "Auto-connect on startup",
            currentValue: settings.autoConnect ? "on" : "off",
            values: ["on", "off"],
          },
        ];

        const container = new Container();
        container.addChild(
          new (class {
            render() {
              return [theme.fg("accent", theme.bold("IDE Settings")), ""];
            }
            invalidate() { }
          })(),
        );

        const list = new SettingsList(
          items,
          Math.min(items.length + 2, 15),
          getSettingsListTheme(),
          (id, newValue) => {
            if (id === "autoConnect") {
              settings.autoConnect = newValue === "on";
            }
            saveSettings(settings);
          },
          () => done(undefined),
        );
        container.addChild(list);

        return {
          render: (w: number) => container.render(w),
          invalidate: () => container.invalidate(),
          handleInput: (data: string) => {
            list.handleInput?.(data);
            _tui.requestRender();
          },
        };
      });
    },
  });

  // -------------------------------------------------------------------
  // /ide command
  // -------------------------------------------------------------------

  pi.registerCommand("ide", {
    description: "Connect to a running IDE (VS Code)",
    handler: async (_args, ctx) => {
      let live: { name: string; path: string }[];
      try {
        live = await findLiveSockets(ctx.cwd);
      } catch (err) {
        ctx.ui.notify(
          `Cannot scan for IDEs: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
        return;
      }

      if (live.length === 0) {
        ctx.ui.notify(
          "No IDE found. Start a supported IDE with the pi extension installed.",
          "warning",
        );
        return;
      }

      let chosen: { name: string; path: string } | null = null;

      if (live.length === 1 && !active) {
        // Only one IDE available and not currently connectedd so just connect!
        chosen = live[0];
      } else {
        // Build selection list.
        const items = live.map((l) => {
          const marker = l.name === active?.ide ? " (connected)" : "";
          return `${l.name}${marker}`;
        });
        items.push("None (disconnect)");

        const sel = await ctx.ui.select("Connect to IDE", items);
        if (!sel) return; // Cancelled.

        if (sel.startsWith("None")) {
          const ide = active?.ide ?? "IDE";
          disconnect();
          ctx.ui.notify(`Disconnected from ${ide}`, "info");
          return;
        }

        const rawName = sel.replace(" (connected)", "");
        chosen = live.find((l) => l.name === rawName)!;
      }

      try {
        await connectTo(chosen.path);
        ctx.ui.notify(`Connected to ${chosen.name}`, "info");
      } catch {
        ctx.ui.notify(`Failed to connect to ${chosen.name}`, "error");
      }
    },
  });

  // -------------------------------------------------------------------
  // Context injection – before each agent turn
  // -------------------------------------------------------------------

  pi.on("before_agent_start", async (_event, _ctx) => {
    const c = active?.latestContext;
    if (!c?.file) return;

    let content = `[IDE Context]\nActive file: ${c.file}`;
    if (c.startLine != null && c.endLine != null) {
      content += `\nSelection: lines ${c.startLine}-${c.endLine}`;
    }

    return {
      message: {
        customType: "ide-context",
        content,
        display: false, // visible in status bar; no need to clutter the chat
      },
    };
  });

  // -------------------------------------------------------------------
  // Store ctx on session start so socket handlers can update status.
  // -------------------------------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    currentCtx = ctx;
    updateStatus();

    // Auto-connect if enabled via flag or settings.
    const flagSet = pi.getFlag("ide-auto-connect");
    if (flagSet || settings.autoConnect) {
      await autoConnect(ctx.cwd);
    }
  });

  // -------------------------------------------------------------------
  // Cleanup on shutdown
  // -------------------------------------------------------------------

  pi.on("session_shutdown", async (event) => {
    // Preserve the IDE socket across session replacements: the IDE context is
    // workspace/editor state, not conversation state. Disconnect only when the
    // extension runtime is actually going away or being reloaded.
    if (event.reason === "quit" || event.reason === "reload") {
      disconnect();
    }
    currentCtx = undefined;
  });
}
