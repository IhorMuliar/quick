// Deploy checks shared by the tests (and so by the Pages workflow, which runs
// `npm test` before publishing).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Why `url` cannot ship, or null. Catches the old REPLACE placeholder and
// anything that is not a real https Worker address.
export function placeholderProblem(url) {
  let u;
  try { u = new URL(url); } catch { return "not a URL"; }
  if (u.protocol !== "https:") return "not https";
  if (/replace|example|placeholder|your|<|>|\.test$|localhost|^\d/i.test(u.hostname)) return `placeholder host ${u.hostname}`;
  if (u.pathname !== "/" || u.search || u.hash) return "must be an origin, without a path";
  return null;
}

// The service-worker cache name for a set of files: "quick-" + the first 12
// hex digits of SHA-256 over every file's name and bytes. Any change to a
// cached file gives a new name, so installed phones fetch the new set.
export function cacheVersion(files, readFile) {
  const h = createHash("sha256");
  for (const f of [...files].sort()) h.update(f).update("\0").update(readFile(f)).update("\0");
  return `quick-${h.digest("hex").slice(0, 12)}`;
}

export const readApp = (f) => readFileSync(new URL(`../${f === "./" ? "index.html" : f}`, import.meta.url));
