/**
 * IDE Integration Extension for pi
 *
 * Connects pi to a running IDE (VS Code) so the LLM knows which file and
 * line range the user is looking at.  Pi does NOT read file contents
 * automatically — it only learns the file path and optional selection
 * range, then decides whether to `read` based on the user's prompt.
 *
 * Usage:
 *   /ide        – scan for running IDEs and connect
 *   /ide-review [rev | A..B] – review the working tree, or the given
 *                              commit(s) one by one, in the connected IDE
 *
 * The extension injects an [IDE Context] message into the conversation via
 * the `before_agent_start` event so the model can decide whether to read the
 * file.
 */

import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { Container, type SettingItem, SettingsList } from "@earendil-works/pi-tui";
import type {
  IdeContext,
  IdeMessage,
  IdeReviewRequest,
  IdeReviewResult,
  ReviewChangeset,
  ReviewComment,
  ReviewFile,
} from "./protocol.ts";
import { IDE_SOCK_DIR } from "./protocol.ts";

const execFileAsync = promisify(execFile);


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

  /** Pending review request awaiting the IDE's `reviewResult`. Only one
   *  review may be in flight at a time. */
  private pendingReview: {
    resolve: (r: IdeReviewResult) => void;
    reject: (err: Error) => void;
  } | null = null;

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
        this.failPendingReview("IDE disconnected");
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
    this.failPendingReview("Connection closed");
  }

  /**
   * Send a review request and resolve when the IDE responds with the result.
   * Rejects if a review is already pending or if the connection drops.
   */
  requestReview(req: IdeReviewRequest): Promise<IdeReviewResult> {
    return new Promise<IdeReviewResult>((resolve, reject) => {
      this.pendingReview = { resolve, reject };
      try {
        this.socket.write(JSON.stringify(req) + "\n");
      } catch (err) {
        this.pendingReview = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private failPendingReview(reason: string): void {
    const p = this.pendingReview;
    this.pendingReview = null;
    p?.reject(new Error(reason));
  }

  private onData(chunk: Buffer): void {
    this.recvBuffer += chunk.toString("utf8");
    if (this.recvBuffer.length > IdeConnection.MAX_BUFFER) {
      this.disposed = true;
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.failPendingReview("IDE sent oversized data");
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
      case "reviewResult": {
        const p = this.pendingReview;
        this.pendingReview = null;
        p?.resolve(msg);
        break;
      }
      // Unknown opcodes are ignored for forward compatibility.
    }
  }
}


let active: IdeConnection | null = null;

/** Stored so socket data handlers can update the status bar. */
let currentCtx: ExtensionContext | undefined;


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


async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/**
 * List files changed between `base` and `commit`, or between `base` and
 * the working tree (staged and unstaged) when `commit` is omitted.
 */
async function listChangedFiles(
  cwd: string,
  base: string,
  commit?: string,
): Promise<ReviewFile[]> {
  // -z: NUL-separated, unquoted paths. -M: pair renames so the pre-change
  // side of the diff is read from the old path.
  const args = ["diff", "--name-status", "-z", "-M", base];
  if (commit) args.push(commit);
  args.push("--");
  const tok = (await git(cwd, args)).split("\0");

  const files: ReviewFile[] = [];
  for (let i = 0; i + 1 < tok.length; ) {
    const code = tok[i++];
    if (code[0] === "R" || code[0] === "C") {
      // Rename/copy ("R<score>"): old path, then new path.
      const oldPath = tok[i++];
      files.push({ path: tok[i++], oldPath, status: "modified" });
    } else {
      const status =
        code === "A" ? "added" : code === "D" ? "deleted" : "modified";
      files.push({ path: tok[i++], status });
    }
  }
  return files;
}

/**
 * Build the changesets to review from the `/ide-review` argument:
 *   • empty   – the working tree against HEAD
 *   • `A..B`  – every commit in the range, oldest first
 *   • `rev`   – that single commit
 * Merge commits have no single diff to review and are skipped; their
 * short ids are returned so the caller can warn. Commits that touch no
 * files are dropped.
 */
async function listChangesets(
  cwd: string,
  spec: string,
): Promise<{ changesets: ReviewChangeset[]; merges: string[] }> {
  if (!spec) {
    const base = (await git(cwd, ["rev-parse", "--verify", "HEAD"])).trim();
    const files = await listChangedFiles(cwd, base);
    return { changesets: files.length > 0 ? [{ base, files }] : [], merges: [] };
  }

  // Keep the argument from being parsed as a git option.
  if (spec.startsWith("-")) throw new Error(`invalid revision '${spec}'`);
  // `rev^!` is "rev without its parents", i.e. exactly that one commit.
  const revs = spec.includes("..") ? spec : `${spec}^!`;
  const log = await git(cwd, [
    "log",
    "--reverse",
    "--no-show-signature",
    "--format=%H%x1f%P%x1f%s",
    revs,
    "--",
  ]);

  const merges: string[] = [];
  const pending: Promise<ReviewChangeset>[] = [];
  let emptyTree: Promise<string> | undefined;
  for (const line of log.split("\n")) {
    if (!line) continue;
    const [commit, parentList, subject] = line.split("\x1f");
    const parents = parentList.split(" ").filter((p) => p.length > 0);
    if (parents.length > 1) {
      merges.push(commit.slice(0, 7));
      continue;
    }
    pending.push(
      (async () => {
        // A root commit is diffed against the empty tree. Hash it rather
        // than hardcoding the id, which differs for SHA-256 repositories.
        const base =
          parents[0] ??
          (await (emptyTree ??= git(cwd, [
            "hash-object",
            "-t",
            "tree",
            "/dev/null",
          ]).then((s) => s.trim())));
        const files = await listChangedFiles(cwd, base, commit);
        return { commit, subject, base, files };
      })(),
    );
  }
  const changesets = (await Promise.all(pending)).filter(
    (cs) => cs.files.length > 0,
  );
  return { changesets, merges };
}

/**
 * Format review comments as a single feedback message for the agent.
 * Uses the IDE-supplied `context` lines verbatim so the agent sees what the
 * user actually saw in the diff editor.
 */
function formatReviewFeedback(
  comments: ReviewComment[],
  changesets: ReviewChangeset[],
): string {
  const header = `[Review feedback \u2014 ${comments.length} comment${comments.length === 1 ? "" : "s"}]`;

  // Render one markdown block per comment:
  //   <file>:<line(-endLine)?>
  //   ```diff           <- the surrounding context the user saw, if any
  //   …context lines…
  //   ```
  //   > user comment    <- each line of the comment body, blockquoted
  const formatComment = (c: ReviewComment) => {
    const range = c.endLine && c.endLine !== c.line ? `${c.line}-${c.endLine}` : `${c.line}`;
    const side = c.side === "old" ? " (before the change)" : "";
    const ctxBlock =
      c.context.length > 0
        ? "Context (captured at review time):\n```diff\n" +
          c.context.join("\n") +
          "\n```\n"
        : "";
    const quoted = c.text
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");
    return `${c.file}:${range}${side}\n${ctxBlock}${quoted}`;
  };

  // Commit review: group the comments under the commit they were made on,
  // in commit order. Working-tree review: a flat list.
  const commits = changesets.filter((cs) => cs.commit);
  const body =
    commits.length === 0
      ? comments.map(formatComment).join("\n\n")
      : commits
          .map((cs) => ({ cs, cmts: comments.filter((c) => c.commit === cs.commit) }))
          .filter((g) => g.cmts.length > 0)
          .map(
            ({ cs, cmts }) =>
              `## Commit ${cs.commit!.slice(0, 12)} ("${cs.subject}")\n\n` +
              cmts.map(formatComment).join("\n\n"),
          )
          .join("\n\n");

  const lines = [
    header,
    "",
    body,
    "",
    "Each comment shows a few lines around the commented region. Try to address it",
    `from the snippet; if you need more, look at ${commits.length === 0 ? "git diff" : "git show <commit>"} first, then the whole`,
    "file. Use grep when cross-file impact matters. Push back if a comment seems",
    "wrong or you disagree — that's part of review. Ask if a comment is ambiguous.",
    "Before doing anything, present your plan and ask for confirmation.",
  ];
  if (commits.length > 0) {
    lines.push(
      "Once agreed, fix each comment in the commit it was made on (fixup commits and",
      "an autosquash rebase), not in a new commit on top.",
    );
  }
  return lines.join("\n");
}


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


export default function ide(pi: ExtensionAPI) {

  let settings = loadSettings();

  pi.registerFlag("ide-auto-connect", {
    description: "Auto-connect to a running IDE on startup",
    type: "boolean",
    default: false,
  });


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


  pi.registerCommand("ide-review", {
    description:
      "Review the working tree, or [rev | A..B] commit by commit, in the connected IDE; comments are sent back as feedback",
    handler: async (args, ctx) => {
      const conn = active;
      if (!conn) {
        ctx.ui.notify(
          "No IDE connected. Run /ide to connect first.",
          "warning",
        );
        return;
      }

      const spec = args.trim();
      if (/\s/.test(spec)) {
        ctx.ui.notify("Usage: /ide-review [rev | A..B]", "warning");
        return;
      }

      let changesets: ReviewChangeset[];
      let merges: string[];
      try {
        ({ changesets, merges } = await listChangesets(ctx.cwd, spec));
      } catch (err) {
        ctx.ui.notify(
          `Cannot list changes: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
        return;
      }

      if (merges.length > 0) {
        ctx.ui.notify(
          `Skipping ${merges.length} merge commit${merges.length === 1 ? "" : "s"}: ${merges.join(", ")}`,
          "warning",
        );
      }

      if (changesets.length === 0) {
        ctx.ui.notify("No changes to review.", "info");
        return;
      }

      ctx.ui.setStatus("ide-review", ctx.ui.theme.fg("accent", "review: waiting for IDE…"));
      let result: IdeReviewResult;
      try {
        result = await conn.requestReview({ changesets });
      } catch (err) {
        ctx.ui.setStatus("ide-review", undefined);
        ctx.ui.notify(
          `Review failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
        return;
      }
      ctx.ui.setStatus("ide-review", undefined);

      if (result.status === "cancelled") {
        ctx.ui.notify("Review cancelled", "info");
        return;
      }

      if (result.comments.length === 0) {
        ctx.ui.notify("Review approved with no comments", "info");
        return;
      }

      pi.sendMessage(
        {
          customType: "ide-review-feedback",
          content: formatReviewFeedback(result.comments, changesets),
          display: true,
        },
        { triggerTurn: true },
      );

      ctx.ui.notify(
        `Sent ${result.comments.length} review comment(s) to the agent`,
        "info",
      );
    },
  });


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

  pi.on("session_start", async (_event, ctx) => {
    currentCtx = ctx;
    updateStatus();

    // Auto-connect if enabled via flag or settings.
    const flagSet = pi.getFlag("ide-auto-connect");
    if (flagSet || settings.autoConnect) {
      await autoConnect(ctx.cwd);
    }
  });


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
