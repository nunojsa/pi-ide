/**
 * Review feature — VS Code side. One module, one feature.
 *
 * Implements the IDE-side review flow end to end:
 *   • Review session lifecycle (start, comment threads, submit/cancel)
 *   • Diff editor opener for each changeset pi sends: the working tree
 *     against HEAD, or a single commit against its parent. An empty
 *     document stands in for the missing side of added/deleted files.
 *   • Side-panel tree of the review (gated on the `pi-ide.reviewActive`
 *     context key in package.json): a flat file list for the working
 *     tree, files grouped under each commit otherwise
 *   • Per-comment unified-diff snippet capture (with `>` markers on
 *     commented lines, falling back to a numbered excerpt of the
 *     commented side when no hunk covers the commented line)
 *
 * Only one review is active per VS Code window.
 *
 * Public surface (used by extension.ts):
 *   • registerReviewCommands(context) — call once on activation; sets up
 *     all review commands, the empty-doc content provider, and the side
 *     panel tree.
 *   • startReview(request, workspaceRoot, send) — invoke when a `review`
 *     message arrives from pi..
 */

import * as vscode from "vscode";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  IdeReviewRequest,
  IdeReviewResult,
  ReviewChangeset,
  ReviewComment,
  ReviewFile,
} from "../protocol.ts";
import type { API as GitApi, GitExtension } from "./@types/git";

const execFileAsync = promisify(execFile);

const REVIEW_ACTIVE_CONTEXT_KEY = "pi-ide.reviewActive";

/** Maximum lines of context before the commented range in a captured
 *  diff snippet. Acts as a ceiling — the actual count is bounded by how
 *  much context git includes in the hunk (default `-U3`). */
const CONTEXT_BEFORE = 7;

/** ±N lines used for the post-change excerpt fallback when there is no
 *  diff hunk covering the commented line (e.g. the line is unchanged). */
const FALLBACK_CONTEXT_LINES = 3;

/** Scheme of the read-only documents holding a file as of a git object
 *  (`?ref=<object id>`). Served by the content provider registered in
 *  {@link registerReviewCommands}. */
const REVIEW_SCHEME = "pi-review";

/** Synthetic empty document used as a side of a diff when the file
 *  doesn't exist before (added) or after (deleted) the change. */
const EMPTY_URI = vscode.Uri.from({ scheme: REVIEW_SCHEME, path: "/empty" });

// ---------------------------------------------------------------------------
// vscode.git API access. Types come from the vendored ./types/git.d.ts
// (see that file's header for refresh procedure).
// ---------------------------------------------------------------------------

async function getGitApi(): Promise<GitApi | null> {
  const ext = vscode.extensions.getExtension<GitExtension>("vscode.git");
  if (!ext) return null;
  if (!ext.isActive) {
    try {
      await ext.activate();
    } catch {
      return null;
    }
  }
  return ext.exports.getAPI(1);
}

// ---------------------------------------------------------------------------
// Review entries: one per file per changeset, with both sides of its diff.
// ---------------------------------------------------------------------------

interface ReviewEntry {
  changeset: ReviewChangeset;
  file: ReviewFile;
  /** Pre-change side; EMPTY_URI for added files. */
  left: vscode.Uri;
  /** Post-change side: the file itself for the working tree, the file as
   *  of the commit otherwise; EMPTY_URI for deleted files. */
  right: vscode.Uri;
}

function makeEntry(
  workspaceRoot: string,
  changeset: ReviewChangeset,
  file: ReviewFile,
): ReviewEntry {
  // `side` keeps the URIs unique: when a file changes in two consecutive
  // commits, the first one's post-change side and the second one's
  // pre-change side are the same blob, but must be distinct documents so
  // a comment lands on the diff it was written in.
  const at = (rel: string, ref: string, side: "old" | "new") =>
    vscode.Uri.file(path.join(workspaceRoot, rel)).with({
      scheme: REVIEW_SCHEME,
      query: new URLSearchParams({ ref, side }).toString(),
    });

  const left =
    file.status === "added"
      ? EMPTY_URI
      : at(file.oldPath ?? file.path, changeset.base, "old");
  const right =
    file.status === "deleted"
      ? EMPTY_URI
      : changeset.commit
        ? at(file.path, changeset.commit, "new")
        : vscode.Uri.file(path.join(workspaceRoot, file.path));
  return { changeset, file, left, right };
}

/** Short name of a changeset for titles: short commit id or "Working Tree". */
function changesetRef(changeset: ReviewChangeset): string {
  return changeset.commit ? changeset.commit.slice(0, 7) : "Working Tree";
}

function commentCountLabel(n: number): string | undefined {
  return n > 0 ? `${n} comment${n === 1 ? "" : "s"}` : undefined;
}

// ---------------------------------------------------------------------------
// Side-panel tree provider
//
// Visible only while a review is active (gated by `pi-ide.reviewActive`).
// Working tree: a flat list of files. Commits: one expandable item per
// commit with its files below. Clicking a file opens its diff via
// `pi-ide.openReviewDiff`. File icons come from VS Code's built-in icon
// theme via `resourceUri`.
// ---------------------------------------------------------------------------

class ChangesetItem extends vscode.TreeItem {
  constructor(
    public readonly changeset: ReviewChangeset,
    commentCount: number,
  ) {
    super(
      `${changesetRef(changeset)} ${changeset.subject ?? ""}`,
      vscode.TreeItemCollapsibleState.Expanded,
    );
    this.iconPath = new vscode.ThemeIcon("git-commit");
    this.tooltip = `${changeset.commit}\n${changeset.subject ?? ""}`;
    this.description = commentCountLabel(commentCount);
  }
}

class FileItem extends vscode.TreeItem {
  constructor(entry: ReviewEntry, workspaceRoot: string, commentCount: number) {
    super(entry.file.path, vscode.TreeItemCollapsibleState.None);
    const resource = vscode.Uri.file(path.join(workspaceRoot, entry.file.path));
    // resourceUri makes VS Code render the appropriate file-type icon.
    this.resourceUri = resource;
    this.tooltip = resource.fsPath;
    this.description = commentCountLabel(commentCount);
    this.command = {
      command: "pi-ide.openReviewDiff",
      title: "Open Change",
      arguments: [entry],
    };
  }
}

type ReviewTreeItem = ChangesetItem | FileItem;

class ReviewTreeProvider implements vscode.TreeDataProvider<ReviewTreeItem> {
  private readonly _onDidChange = new vscode.EventEmitter<ReviewTreeItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private entries: ReviewEntry[] = [];
  private workspaceRoot = "";
  private counts = new Map<ReviewEntry, number>();

  setReview(workspaceRoot: string, entries: ReviewEntry[]): void {
    this.workspaceRoot = workspaceRoot;
    this.entries = entries;
    this.counts.clear();
    this._onDidChange.fire(undefined);
  }

  clear(): void {
    this.entries = [];
    this.counts.clear();
    this._onDidChange.fire(undefined);
  }

  /** Replace per-entry comment counts. */
  setCounts(counts: Map<ReviewEntry, number>): void {
    this.counts = counts;
    this._onDidChange.fire(undefined);
  }

  getTreeItem(element: ReviewTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ReviewTreeItem): ReviewTreeItem[] {
    if (element instanceof FileItem) return [];
    const files = (cs?: ReviewChangeset) =>
      this.entries
        .filter((e) => !cs || e.changeset === cs)
        .map((e) => new FileItem(e, this.workspaceRoot, this.counts.get(e) ?? 0));
    if (element) return files(element.changeset);
    if (!this.entries[0]?.changeset.commit) return files();

    const changesets = [...new Set(this.entries.map((e) => e.changeset))];
    return changesets.map((cs) => {
      let n = 0;
      for (const e of this.entries) {
        if (e.changeset === cs) n += this.counts.get(e) ?? 0;
      }
      return new ChangesetItem(cs, n);
    });
  }
}

const reviewTree = new ReviewTreeProvider();

let nextCommentId = 1;

/**
 * A review comment with a stable identity.
 *
 * Identity matters twice over:
 *   • VS Code keys its internal comment handles off the *object* stored
 *     in `thread.comments`, so replacing that object on every mode
 *     switch churns the handles.
 *   • Command arguments come back as the very object currently held by
 *     the thread, so any bookkeeping (e.g. the pre-edit body) must live
 *     on that object rather than in a side map keyed by a stale one.
 *
 * Hence: mutate in place, never spread-copy, and carry `savedBody` here.
 */
class ReviewCommentItem implements vscode.Comment {
  readonly id = nextCommentId++;
  readonly author: vscode.CommentAuthorInformation = { name: "you" };
  readonly contextValue = "pi-ide.review";
  mode = vscode.CommentMode.Preview;
  /** Body as of entering edit mode; cancel restores it. */
  savedBody: string | vscode.MarkdownString | undefined;

  constructor(public body: string | vscode.MarkdownString) {}
}

interface ReviewState {
  controller: vscode.CommentController;
  /** Threads created by the user during this review. */
  threads: Set<vscode.CommentThread>;
  /** Every diff side of this review, keyed by `uri.toString()`. Scopes
   *  commenting and tab cleanup, and tells which file, changeset and side
   *  a comment thread belongs to. */
  sides: Map<string, { entry: ReviewEntry; side: "old" | "new" }>;
  workspaceRoot: string;
  send: (result: IdeReviewResult) => void;
  /** Set after submit/cancel to prevent double-finalization. */
  finished: boolean;
}

let state: ReviewState | null = null;

export function registerReviewCommands(
  context: vscode.ExtensionContext,
): void {
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("pi-ide.reviewFiles", reviewTree),
    vscode.workspace.registerTextDocumentContentProvider(REVIEW_SCHEME, {
      async provideTextDocumentContent(uri) {
        const ref = new URLSearchParams(uri.query).get("ref");
        if (!ref) return ""; // EMPTY_URI
        const file = vscode.Uri.file(uri.fsPath);
        const repo = (await getGitApi())?.getRepository(file);
        if (!repo) throw new Error(`No git repository for ${file.fsPath}`);
        return repo.show(ref, file.fsPath);
      },
    }),
    // NOTE: these ids must match `contributes.commands` / `contributes.menus`
    // in package.json. A mismatch is silent at build time and shows up only
    // as "command not found" when the button is clicked.
    vscode.commands.registerCommand(
      "pi-ide.addComment",
      (reply: vscode.CommentReply) => addComment(reply),
    ),
    vscode.commands.registerCommand(
      "pi-ide.editComment",
      (comment: vscode.Comment) => editComment(comment),
    ),
    vscode.commands.registerCommand(
      "pi-ide.saveComment",
      (comment: vscode.Comment) => saveComment(comment),
    ),
    vscode.commands.registerCommand(
      "pi-ide.cancelEditComment",
      (comment: vscode.Comment) => cancelEditComment(comment),
    ),
    vscode.commands.registerCommand(
      "pi-ide.deleteComment",
      (comment: vscode.Comment) => deleteComment(comment),
    ),
    vscode.commands.registerCommand("pi-ide.submitReview", () =>
      finishReview("submitted"),
    ),
    vscode.commands.registerCommand("pi-ide.cancelReview", () =>
      finishReview("cancelled"),
    ),
    vscode.commands.registerCommand(
      "pi-ide.openReviewDiff",
      (entry: ReviewEntry) => openReviewDiff(entry),
    ),
  );
}


/** Open the diff of one file of one changeset. */
async function openReviewDiff(entry: ReviewEntry): Promise<void> {
  const title = `${path.basename(entry.file.path)} (${changesetRef(entry.changeset)})`;
  await vscode.commands.executeCommand(
    "vscode.diff",
    entry.left,
    entry.right,
    title,
  );
}


/**
 * Process an incoming review request. If a review is already in
 * progress, the new request is rejected with a cancelled result so pi
 * unblocks cleanly; pi guarantees one at a time, so this is defensive.
 */
export async function startReview(
  request: IdeReviewRequest,
  workspaceRoot: string,
  send: (result: IdeReviewResult) => void,
): Promise<void> {
  // The changesets check rejects requests from a pi that predates them,
  // which would otherwise throw here and leave pi waiting forever.
  if (state || !Array.isArray(request.changesets)) {
    send({ type: "reviewResult", status: "cancelled", comments: [] });
    return;
  }

  const entries = request.changesets.flatMap((cs) =>
    cs.files.map((f) => makeEntry(workspaceRoot, cs, f)),
  );
  const sides: ReviewState["sides"] = new Map();
  for (const entry of entries) {
    if (entry.left !== EMPTY_URI) {
      sides.set(entry.left.toString(), { entry, side: "old" });
    }
    if (entry.right !== EMPTY_URI) {
      sides.set(entry.right.toString(), { entry, side: "new" });
    }
  }

  const controller = vscode.comments.createCommentController(
    "pi-ide.review",
    "Pi Review",
  );
  controller.commentingRangeProvider = {
    provideCommentingRanges(document) {
      // Only the sides of this review's diffs. In a working-tree review
      // the post-change side is the file itself, so a plain editor of it
      // is commentable too.
      if (!sides.has(document.uri.toString())) return [];
      const last = Math.max(0, document.lineCount - 1);
      return [new vscode.Range(0, 0, last, 0)];
    },
  };

  state = {
    controller,
    threads: new Set(),
    sides,
    workspaceRoot,
    send,
    finished: false,
  };

  await vscode.commands.executeCommand(
    "setContext",
    REVIEW_ACTIVE_CONTEXT_KEY,
    true,
  );
  reviewTree.setReview(workspaceRoot, entries);
  refreshCounts();

  // Reveal the side panel so the user immediately sees the file list.
  await vscode.commands.executeCommand("pi-ide.reviewFiles.focus");

  // Open the first file's diff so the user has something to look at;
  // the side panel handles navigation to the rest. Auto-opening every
  // file tends to land them all in the same preview tab, which is
  // confusing.
  const first = entries[0];
  if (first) {
    try {
      await openReviewDiff(first);
    } catch {
      // Best-effort — user can still pick from the side panel.
    }
  }
}

/**
 * Add a comment to a thread (creates the thread on first comment) in
 * response to the user clicking the inline "Reply" / post button.
 */
function addComment(reply: vscode.CommentReply): void {
  if (!state) return;
  const thread = reply.thread;
  const comment = new ReviewCommentItem(new vscode.MarkdownString(reply.text));
  thread.comments = [...thread.comments, comment];
  state.threads.add(thread);
  refreshCounts();
}

/** Switch a comment to editing mode, snapshotting its body for cancel. */
function editComment(comment: vscode.Comment): void {
  updateComment(comment, (c) => {
    c.savedBody = c.body;
    c.mode = vscode.CommentMode.Editing;
  });
}

/** Persist the edited body and return the comment to preview mode. */
function saveComment(comment: vscode.Comment): void {
  // VS Code has already written the edited text into `c.body`.
  updateComment(comment, (c) => {
    c.savedBody = undefined;
    c.mode = vscode.CommentMode.Preview;
  });
}

/** Restore the original body and return the comment to preview mode. */
function cancelEditComment(comment: vscode.Comment): void {
  updateComment(comment, (c) => {
    if (c.savedBody !== undefined) c.body = c.savedBody;
    c.savedBody = undefined;
    c.mode = vscode.CommentMode.Preview;
  });
}

/** Remove a comment; dispose the thread if it becomes empty. */
function deleteComment(comment: vscode.Comment): void {
  if (!state) return;
  const found = findComment(comment);
  if (!found) return;
  const { thread, target } = found;
  thread.comments = thread.comments.filter((c) => c !== target);
  if (thread.comments.length === 0) {
    state.threads.delete(thread);
    thread.dispose();
  }
  refreshCounts();
}

/**
 * Apply `mutate` to the live comment object and re-assign the thread's
 * array so VS Code picks the change up. The comment objects themselves
 * are reused — see {@link ReviewCommentItem}.
 */
function updateComment(
  comment: vscode.Comment,
  mutate: (c: ReviewCommentItem) => void,
): void {
  const found = findComment(comment);
  if (!found) return;
  mutate(found.target);
  found.thread.comments = [...found.thread.comments];
}

/**
 * Resolve a comment passed as a command argument back to the live object
 * held by its thread. VS Code normally hands back that exact object, but
 * we also match on `id` so a copy still resolves.
 */
function findComment(
  comment: vscode.Comment,
): { thread: vscode.CommentThread; target: ReviewCommentItem } | undefined {
  if (!state) return undefined;
  const id = (comment as Partial<ReviewCommentItem>).id;
  for (const thread of state.threads) {
    for (const c of thread.comments) {
      if (
        c === comment ||
        (id !== undefined && (c as ReviewCommentItem).id === id)
      ) {
        return { thread, target: c as ReviewCommentItem };
      }
    }
  }
  return undefined;
}

/* Push per-file comment counts to the side panel. */
function refreshCounts(): void {
  if (!state) return;
  const counts = new Map<ReviewEntry, number>();
  for (const t of state.threads) {
    const entry = state.sides.get(t.uri.toString())?.entry;
    if (!entry) continue;
    counts.set(entry, (counts.get(entry) ?? 0) + t.comments.length);
  }
  reviewTree.setCounts(counts);
}

async function finishReview(
  status: "submitted" | "cancelled",
): Promise<void> {
  const s = state;
  if (!s || s.finished) return;
  s.finished = true;

  let comments: ReviewComment[] = [];
  if (status === "submitted") {
    comments = await Promise.all(
      Array.from(s.threads).map((t) => serializeThread(t, s)),
    );
  }

  s.send({ type: "reviewResult", status, comments });

  // Close the diff tabs of this review, and any stray read-only snapshot
  // tabs (e.g. "Open File" from a commit diff). Diffs only, otherwise, so
  // user-opened plain editors of the same files survive.
  for (const group of vscode.window.tabGroups.all) {
    const toClose = group.tabs.filter(
      (tab) =>
        (tab.input instanceof vscode.TabInputTextDiff &&
          (s.sides.has(tab.input.original.toString()) ||
            s.sides.has(tab.input.modified.toString()))) ||
        (tab.input instanceof vscode.TabInputText &&
          tab.input.uri.scheme === REVIEW_SCHEME),
    );
    if (toClose.length > 0) {
      await vscode.window.tabGroups.close(toClose);
    }
  }

  for (const t of s.threads) t.dispose();
  s.controller.dispose();
  reviewTree.clear();
  await vscode.commands.executeCommand(
    "setContext",
    REVIEW_ACTIVE_CONTEXT_KEY,
    false,
  );
  state = null;
}

async function serializeThread(
  thread: vscode.CommentThread,
  s: ReviewState,
): Promise<ReviewComment> {
  // `range` is optional in newer API (file-level comments). Our
  // commenting range provider only ever yields line ranges, so this
  // branch is the expected path; fall back to line 1 if a thread somehow
  // lacks a range.
  const range = thread.range;
  const startLine = (range ? range.start.line : 0) + 1; // VS Code is 0-indexed
  const endLine = (range ? range.end.line : 0) + 1;
  // Threads only exist on review sides (see commentingRangeProvider).
  const found = s.sides.get(thread.uri.toString());
  const filePath = found
    ? found.side === "old"
      ? (found.entry.file.oldPath ?? found.entry.file.path)
      : found.entry.file.path
    : path.relative(s.workspaceRoot, thread.uri.fsPath);
  const text = thread.comments
    .map((c) => (typeof c.body === "string" ? c.body : c.body.value))
    .filter((s) => s.length > 0)
    .join("\n\n");

  // Prefer a unified-diff snippet so the agent sees +/- changes around
  // the commented line. Fall back to a plain excerpt of the commented
  // side when there is no hunk covering the line (e.g. it is unchanged).
  let context: string[] = [];
  if (found) {
    const diffCtx = await getDiffContext(
      s.workspaceRoot,
      found.entry,
      found.side,
      startLine,
      endLine,
    );
    if (diffCtx && diffCtx.length > 0) context = diffCtx;
  }
  if (context.length === 0) {
    try {
      const doc = await vscode.workspace.openTextDocument(thread.uri);
      const total = doc.lineCount;
      const from = Math.max(1, startLine - FALLBACK_CONTEXT_LINES);
      const to = Math.min(total, endLine + FALLBACK_CONTEXT_LINES);
      const gutterWidth = String(to).length;
      for (let ln = from; ln <= to; ln++) {
        const line = doc.lineAt(ln - 1).text;
        const inComment = ln >= startLine && ln <= endLine;
        const marker = inComment ? ">" : " ";
        const num = String(ln).padStart(gutterWidth, " ");
        context.push(`${marker} ${num}  ${line}`);
      }
    } catch {
      // Best-effort context capture.
    }
  }

  const comment: ReviewComment = {
    file: filePath,
    line: startLine,
    text,
    context,
  };
  if (endLine !== startLine) comment.endLine = endLine;
  if (found?.entry.changeset.commit) comment.commit = found.entry.changeset.commit;
  if (found?.side === "old") comment.side = "old";
  return comment;
}


interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Lines including their leading `+`/`-`/` ` marker. */
  lines: string[];
}

/**
 * Pull the entry's diff, locate the hunk containing the commented
 * line(s) on the commented side, and render up to {@link CONTEXT_BEFORE}
 * lines of context before plus the commented range itself, with `>`
 * marking commented lines. Returns null when no useful diff context can
 * be produced (no hunk covers the line, git unavailable, etc.) — callers
 * should fall back to an excerpt of the commented side in that case.
 */
async function getDiffContext(
  workspaceRoot: string,
  entry: ReviewEntry,
  side: "old" | "new",
  startLine: number,
  endLine: number,
): Promise<string[] | null> {
  const diff = await getRawDiff(workspaceRoot, entry);
  if (!diff) return null;
  const hunks = parseHunks(diff);
  const hunk = hunks.find((h) => {
    const [start, count] =
      side === "old" ? [h.oldStart, h.oldCount] : [h.newStart, h.newCount];
    return startLine >= start && startLine < start + count;
  });
  if (!hunk) return null;
  return renderHunk(hunk, side, startLine, endLine);
}

/**
 * `git diff <base> [<commit>] -- [<oldPath>] <path>`: the working tree
 * (staged and unstaged) or the commit against `base`. Run directly
 * rather than through the git extension API, whose diff calls take a
 * single path (so renames come out as whole-file additions) and diff
 * commits from the merge base (which fails against the empty tree of a
 * root commit). The git binary is still the one VS Code is set up with.
 */
async function getRawDiff(
  workspaceRoot: string,
  { changeset, file }: ReviewEntry,
): Promise<string | null> {
  const api = await getGitApi();
  if (!api) return null;
  const args = ["diff", "--no-color", "--no-ext-diff", "-M", changeset.base];
  if (changeset.commit) args.push(changeset.commit);
  args.push("--", ...(file.oldPath ? [file.oldPath] : []), file.path);
  try {
    const { stdout } = await execFileAsync(api.git.path, args, {
      cwd: workspaceRoot,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  const lines = diff.split("\n");
  let i = 0;
  // Skip the file header (---/+++ etc.) until the first hunk.
  while (i < lines.length && !lines[i].startsWith("@@")) i++;

  while (i < lines.length) {
    const header = lines[i].match(
      /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/,
    );
    if (!header) {
      i++;
      continue;
    }
    const hunk: Hunk = {
      oldStart: parseInt(header[1], 10),
      oldCount: header[2] ? parseInt(header[2], 10) : 1,
      newStart: parseInt(header[3], 10),
      newCount: header[4] ? parseInt(header[4], 10) : 1,
      lines: [],
    };
    i++;
    while (i < lines.length && !lines[i].startsWith("@@")) {
      const ln = lines[i];
      // A line with no marker (empty string) represents an empty
      // context line in unified diff format; treat as a space marker.
      if (ln.length === 0) {
        hunk.lines.push(" ");
      } else if (ln[0] === "+" || ln[0] === "-" || ln[0] === " ") {
        hunk.lines.push(ln);
      }
      // Lines starting with '\' (e.g. "\ No newline at end of file") are
      // dropped — they don't carry useful review context.
      i++;
    }
    hunks.push(hunk);
  }
  return hunks;
}

/**
 * Render up to {@link CONTEXT_BEFORE} lines before the commented range,
 * followed by the commented range itself. Lines are prefixed with `>`
 * if commented, ` ` otherwise. Line numbers count on the commented
 * side, and lines absent from it (`-` on the new side, `+` on the old
 * side) never get a `>` marker.
 */
function renderHunk(
  hunk: Hunk,
  side: "old" | "new",
  commentStart: number,
  commentEnd: number,
): string[] {
  const out: string[] = [];
  const otherSide = side === "old" ? "+" : "-";
  let lineNo = side === "old" ? hunk.oldStart : hunk.newStart;
  let firstCommentedIdx = -1;
  for (const line of hunk.lines) {
    const marker = line[0];
    if (lineNo > commentEnd) break;
    const isCommented =
      marker !== otherSide && lineNo >= commentStart && lineNo <= commentEnd;
    if (isCommented && firstCommentedIdx === -1) {
      firstCommentedIdx = out.length;
    }
    out.push((isCommented ? ">" : " ") + line);
    if (marker !== otherSide) lineNo++;
  }
  if (firstCommentedIdx > CONTEXT_BEFORE) {
    return out.slice(firstCommentedIdx - CONTEXT_BEFORE);
  }
  return out;
}
