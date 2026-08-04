// =============================================================================
// Runtime values for const enums declared in ./git.d.ts.
//
// Why this file exists:
//   git.d.ts declares `Status` (and other enums) as `const enum`. Declaration
//   files have no runtime backing, and esbuild does not inline const enums
//   from .d.ts files — see https://github.com/evanw/esbuild/issues/3359
//   (closed as not planned). This blocks runtime use such as
//   `case Status.INDEX_ADDED:`.
//
// Pattern:
//   Mirror the enum as a frozen object literal with a `satisfies typeof <enum>`
//   clause. The compiler validates our values against the upstream d.ts —
//   any drift (reorder, added/removed variant) fails type-check, so this is
//   not silent duplication.
//
// This is the same pattern microsoft/vscode adopted for its own git
// extension when it migrated to esbuild — see
// https://github.com/microsoft/vscode/pull/298108
// (extensions/git/src/api/git.constants.ts). We mirror only `Status` because
// it is the only enum we use; the upstream file covers all of them.
// =============================================================================

import type * as git from "./git";

export type Status = git.Status;

export const Status = Object.freeze({
  INDEX_MODIFIED: 0,
  INDEX_ADDED: 1,
  INDEX_DELETED: 2,
  INDEX_RENAMED: 3,
  INDEX_COPIED: 4,

  MODIFIED: 5,
  DELETED: 6,
  UNTRACKED: 7,
  IGNORED: 8,
  INTENT_TO_ADD: 9,
  INTENT_TO_RENAME: 10,
  TYPE_CHANGED: 11,

  ADDED_BY_US: 12,
  ADDED_BY_THEM: 13,
  DELETED_BY_US: 14,
  DELETED_BY_THEM: 15,
  BOTH_ADDED: 16,
  BOTH_DELETED: 17,
  BOTH_MODIFIED: 18,
}) satisfies typeof git.Status;
