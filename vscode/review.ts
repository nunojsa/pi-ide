/**
 * Review feature — VS Code side. One module, one feature.
 *
 * Implements the IDE-side review flow end to end:
 *   • Review session lifecycle (start, comment threads, submit/cancel)
 *   • Diff editor opener (working-tree vs HEAD, with empty-document URIs
 *     substituted on the missing side for added/deleted files)
 *   • Side-panel tree of files in the active review (gated on the
 *     `pi-ide.reviewActive` context key in package.json)
 *   • Per-comment unified-diff snippet capture (with `>` markers on
 *     commented lines, falling back to a numbered post-change excerpt
 *     when no hunk covers the commented line)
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
import type {
  IdeReviewRequest,
  IdeReviewResult,
  ReviewComment,
} from "../protocol.ts";
import type {
  API as GitApi,
  GitExtension,
  Repository as GitRepository,
} from "./@types/git";
import { Status } from "./@types/git.constants.ts";

const REVIEW_ACTIVE_CONTEXT_KEY = "pi-ide.reviewActive";

/** Maximum lines of context before the commented range in a captured
 *  diff snippet. Acts as a ceiling — the actual count is bounded by how
 *  much context git includes in the hunk (default `-U3`). */
const CONTEXT_BEFORE = 7;

/** ±N lines used for the post-change excerpt fallback when there is no
 *  diff hunk covering the commented line (e.g. the line is unchanged). */
const FALLBACK_CONTEXT_LINES = 3;

/** Synthetic empty document used as a side of a diff when the file
 *  doesn't exist at HEAD (new) or in the working tree (deleted). The
 *  content provider is registered in {@link registerReviewCommands}. */
const EMPTY_URI = vscode.Uri.parse("pi-review-empty:/empty");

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
// Side-panel tree provider
//
// Visible only while a review is active (gated by `pi-ide.reviewActive`).
// Each item is a file; clicking opens its diff via `pi-ide.openReviewDiff`.
// File icons come from VS Code's built-in icon theme via `resourceUri`.
// ---------------------------------------------------------------------------

class FileItem extends vscode.TreeItem {
  constructor(
    public readonly relPath: string,
    public readonly resource: vscode.Uri,
    commentCount: number,
  ) {
    super(relPath, vscode.TreeItemCollapsibleState.None);
    // resourceUri makes VS Code render the appropriate file-type icon.
    this.resourceUri = resource;
    this.tooltip = resource.fsPath;
    if (commentCount > 0) {
      this.description = `${commentCount} comment${commentCount === 1 ? "" : "s"}`;
    }
    this.command = {
      command: "pi-ide.openReviewDiff",
      title: "Open Change",
      arguments: [resource],
    };
  }
}

class ReviewTreeProvider implements vscode.TreeDataProvider<FileItem> {
  private readonly _onDidChange = new vscode.EventEmitter<FileItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChange.event;

  private files: string[] = [];
  private workspaceRoot = "";
  /** Comment count keyed by absolute fsPath. */
  private counts = new Map<string, number>();

  setReview(workspaceRoot: string, files: string[]): void {
    this.workspaceRoot = workspaceRoot;
    this.files = files;
    this.counts.clear();
    this._onDidChange.fire(undefined);
  }

  clear(): void {
    this.files = [];
    this.counts.clear();
    this._onDidChange.fire(undefined);
  }

  /** Replace per-file counts. Caller passes a Map<fsPath, count>. */
  setCounts(counts: Map<string, number>): void {
    this.counts = counts;
    this._onDidChange.fire(undefined);
  }

  getTreeItem(element: FileItem): vscode.TreeItem {
    return element;
  }

  getChildren(): FileItem[] {
    return this.files.map((rel) => {
      const fsPath = path.join(this.workspaceRoot, rel);
      const uri = vscode.Uri.file(fsPath);
      return new FileItem(rel, uri, this.counts.get(fsPath) ?? 0);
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
  /** fsPaths of files in this review (scopes commentingRangeProvider). */
  reviewPaths: Set<string>;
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
    vscode.workspace.registerTextDocumentContentProvider("pi-review-empty", {
      provideTextDocumentContent: () => "",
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
      (resource: vscode.Uri) => openReviewDiff(resource),
    ),
  );
}


/**
 * Open a working-tree-vs-HEAD diff for a single file. Works uniformly
 * for modified, added (new), and deleted files by substituting an empty
 * document on whichever side doesn't exist. `toGitUri(uri, "HEAD")`
 * errors on open if the path doesn't exist at HEAD, hence EMPTY_URI for
 * new / deleted files.
 */
async function openReviewDiff(resource: vscode.Uri): Promise<void> {
  const api = await getGitApi();
  if (!api) return;

  let leftUri: vscode.Uri;
  let rightUri: vscode.Uri;
  const repo = api.getRepository(resource);
  const change = repo
    ? [...repo.state.indexChanges, ...repo.state.workingTreeChanges].find(
        (c) => c.uri.fsPath === resource.fsPath,
      )
    : undefined;
  switch (change?.status) {
    case Status.INDEX_ADDED:
    case Status.INTENT_TO_ADD:
      leftUri = EMPTY_URI;
      rightUri = resource;
      break;
    case Status.INDEX_DELETED:
    case Status.DELETED:
      leftUri = api.toGitUri(resource, "HEAD");
      rightUri = EMPTY_URI;
      break;
    default:
      leftUri = api.toGitUri(resource, "HEAD");
      rightUri = resource;
      break;
  }

  const title = `${path.basename(resource.fsPath)} (Working Tree)`;
  await vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, title);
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
  if (state) {
    send({ type: "reviewResult", status: "cancelled", comments: [] });
    return;
  }

  const reviewPaths = new Set(
    request.files.map((f) => path.join(workspaceRoot, f)),
  );

  const controller = vscode.comments.createCommentController(
    "pi-ide.review",
    "Pi Review",
  );
  controller.commentingRangeProvider = {
    provideCommentingRanges(document) {
      // Match by fsPath because the diff editor presents the same file
      // under both `file:` (right side) and `git:` (left side) URIs.
      if (!reviewPaths.has(document.uri.fsPath)) return [];
      const last = Math.max(0, document.lineCount - 1);
      return [new vscode.Range(0, 0, last, 0)];
    },
  };

  state = {
    controller,
    threads: new Set(),
    reviewPaths,
    workspaceRoot,
    send,
    finished: false,
  };

  await vscode.commands.executeCommand(
    "setContext",
    REVIEW_ACTIVE_CONTEXT_KEY,
    true,
  );
  reviewTree.setReview(workspaceRoot, request.files);
  refreshCounts();

  // Reveal the side panel so the user immediately sees the file list.
  await vscode.commands.executeCommand("pi-ide.reviewFiles.focus");

  // Open the first file's diff so the user has something to look at;
  // the side panel handles navigation to the rest. Auto-opening every
  // file tends to land them all in the same preview tab, which is
  // confusing.
  const first = request.files[0];
  if (first) {
    const uri = vscode.Uri.file(path.join(workspaceRoot, first));
    try {
      await openReviewDiff(uri);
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
  const counts = new Map<string, number>();
  for (const t of state.threads) {
    counts.set(
      t.uri.fsPath,
      (counts.get(t.uri.fsPath) ?? 0) + t.comments.length,
    );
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
      Array.from(s.threads).map((t) => serializeThread(t, s.workspaceRoot)),
    );
  }

  s.send({ type: "reviewResult", status, comments });

  // Close any diff tabs we opened for this review. Match by the
  // right-hand (modified) side so user-opened plain editors of the same
  // files survive.
  for (const group of vscode.window.tabGroups.all) {
    const toClose = group.tabs.filter(
      (tab) =>
        tab.input instanceof vscode.TabInputTextDiff &&
        s.reviewPaths.has(tab.input.modified.fsPath),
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
  workspaceRoot: string,
): Promise<ReviewComment> {
  // `range` is optional in newer API (file-level comments). Our
  // commenting range provider only ever yields line ranges, so this
  // branch is the expected path; fall back to line 1 if a thread somehow
  // lacks a range.
  const range = thread.range;
  const startLine = (range ? range.start.line : 0) + 1; // VS Code is 0-indexed
  const endLine = (range ? range.end.line : 0) + 1;
  const filePath = path.relative(workspaceRoot, thread.uri.fsPath);
  const text = thread.comments
    .map((c) => (typeof c.body === "string" ? c.body : c.body.value))
    .filter((s) => s.length > 0)
    .join("\n\n");

  // Prefer a unified-diff snippet so the agent sees +/- changes around
  // the commented line. Fall back to a plain post-change excerpt when
  // there is no hunk covering the line (e.g. it is unchanged).
  let context: string[] = [];
  if (thread.uri.scheme === "file") {
    const diffCtx = await getDiffContext(
      workspaceRoot,
      thread.uri.fsPath,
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
 * Pull `git diff HEAD -- <file>` for a path, locate the hunk containing
 * the commented line(s), and render up to {@link CONTEXT_BEFORE} lines
 * of context before plus the commented range itself, with `>` marking
 * commented lines. Returns null when no useful diff context can be
 * produced (no hunk covers the line, git unavailable, etc.) — callers
 * should fall back to a post-change excerpt in that case.
 */
async function getDiffContext(
  workspaceRoot: string,
  filePath: string,
  startLine: number,
  endLine: number,
): Promise<string[] | null> {
  const diff = await getRawDiff(workspaceRoot, filePath);
  if (!diff) return null;
  const hunks = parseHunks(diff);
  const hunk = hunks.find(
    (h) => startLine >= h.newStart && startLine < h.newStart + h.newCount,
  );
  if (!hunk) return null;
  return renderHunk(hunk, startLine, endLine);
}

async function getRawDiff(
  workspaceRoot: string,
  filePath: string,
): Promise<string | null> {
  const api = await getGitApi();
  if (!api) return null;
  const repo = api.getRepository(vscode.Uri.file(workspaceRoot));
  if (!repo) return null;
  try {
    // `diffWith("HEAD", path)` runs `git diff HEAD -- <path>` — proper
    // working-tree-vs-HEAD diff, including staged-new files. Do NOT use
    // `diffWithHEAD(path)`; despite the name it runs `git diff -- <path>`
    // (working tree vs INDEX) and returns empty for staged-new files.
    return await repo.diffWith("HEAD", filePath);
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
 * if commented, ` ` otherwise. Deleted (`-`) lines never get a `>`
 * marker because the commenting UI only anchors on the new side.
 */
function renderHunk(
  hunk: Hunk,
  commentStart: number,
  commentEnd: number,
): string[] {
  const out: string[] = [];
  let newLine = hunk.newStart;
  let firstCommentedIdx = -1;
  for (const line of hunk.lines) {
    const marker = line[0];
    if (newLine > commentEnd) break;
    const isCommented =
      marker !== "-" && newLine >= commentStart && newLine <= commentEnd;
    if (isCommented && firstCommentedIdx === -1) {
      firstCommentedIdx = out.length;
    }
    out.push((isCommented ? ">" : " ") + line);
    if (marker !== "-") newLine++;
  }
  if (firstCommentedIdx > CONTEXT_BEFORE) {
    return out.slice(firstCommentedIdx - CONTEXT_BEFORE);
  }
  return out;
}
