/**
 * Cross-check command ids: every id referenced by package.json
 * (contributes.commands / contributes.menus) must be registered in the
 * TypeScript sources, and vice versa.
 *
 * A mismatch here is invisible to tsc and to esbuild — it only shows up
 * at runtime as "command 'x' not found" when the user clicks a button.
 */
import { readFileSync, readdirSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url)));

const declared = new Set(pkg.contributes.commands.map((c) => c.command));
const inMenus = new Set();
for (const items of Object.values(pkg.contributes.menus ?? {})) {
  for (const i of items) if (i.command) inMenus.add(i.command);
}

const registered = new Set();
for (const f of readdirSync(new URL(".", import.meta.url))) {
  if (!f.endsWith(".ts")) continue;
  const src = readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
  for (const m of src.matchAll(/registerCommand\(\s*"([^"]+)"/g)) {
    registered.add(m[1]);
  }
}

const problems = [];
for (const id of inMenus) {
  if (!declared.has(id)) problems.push(`menu references undeclared command: ${id}`);
}
for (const id of declared) {
  if (!registered.has(id)) problems.push(`declared but never registered: ${id}`);
}
for (const id of registered) {
  // Programmatic-only commands need no manifest entry, but flag near-misses
  // so a rename on one side is noticed.
  if (!declared.has(id)) problems.push(`registered but not in manifest (ok if programmatic-only): ${id}`);
}

if (problems.length) {
  console.error("command id check FAILED:");
  for (const p of problems) console.error("  - " + p);
  process.exit(1);
}
console.log(`command id check ok (${declared.size} declared, ${registered.size} registered)`);
