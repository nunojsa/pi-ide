/**
 * IDE ↔ Pi protocol types.
 *
 * All messages are newline-delimited JSON (\n terminated) over a Unix domain
 * socket located at <project-root>/.pi/ide/<ide-name>.sock.
 *
 * The IDE name is taken from the socket filename — no in-band handshake is
 * required. Forward compatibility is maintained by adding new opcodes and
 * keeping new fields optional; receivers ignore unknown opcodes.
 */

// ---------------------------------------------------------------------------
// IDE → Pi
// ---------------------------------------------------------------------------

/**
 * Pushed by the IDE whenever the active editor or selection changes
 * (debounced ~200 ms).
 */
export interface IdeContext {
  type: "context";
  file?: string | null;
  startLine?: number;
  endLine?: number;
}

/** Union of every message the IDE can send to pi. New opcodes go here. */
export type IdeMessage = IdeContext;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Name of the directory under `.pi/` that holds IDE sockets. */
export const IDE_SOCK_DIR = "ide";
