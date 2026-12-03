// Static checks on the shipped files: CSP, what is loaded, offline worker, icons.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import vm from "node:vm";
import { BACKUP_URL } from "../config.js";
import { placeholderProblem, cacheVersion, readApp } from "./deploy.js";

const APP = new URL("../", import.meta.url);
const read = (f) => readFileSync(new URL(f, APP), "utf8");
const PAGES = ["index.html", "history.html", "check.html"];
const SHIPPED = readdirSync(APP).filter((f) => /\.(html|js|css|webmanifest)$/.test(f));

function csp(html) {
  const head = html.slice(html.indexOf("<head>") + 6).trimStart();
  assert.ok(head.startsWith('<meta http-equiv="Content-Security-Policy"'), "CSP must come first in <head>");
  const value = /content="([^"]+)"/.exec(head)[1];
  return Object.fromEntries(value.split(";").map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
}

test("every page has a strict CSP first in <head> and no referrer", () => {
  for (const page of PAGES) {
    const html = read(page);
    const p = csp(html);
    assert.deepEqual(p["default-src"], ["'none'"], page);
    assert.deepEqual(p["script-src"], ["'self'"], page);
    assert.deepEqual(p["style-src"], ["'self'"], page);
    assert.deepEqual(p["base-uri"], ["'none'"], page);
    assert.deepEqual(p["form-action"], ["'none'"], page);
    assert.ok(!html.includes("unsafe-"), page);
    assert.ok(html.includes('<meta name="referrer" content="no-referrer">'), page);
  }
});

test("placeholder detection: a placeholder backup URL can never ship", () => {
  for (const bad of ["https://quick-backup.REPLACE.workers.dev", "https://quick-backup.example.workers.dev",
    "http://quick-backup.svintok.workers.dev", "https://quick-backup.test", "https://localhost:8787",
    "https://quick-backup.svintok.workers.dev/v1", "not a url", ""]) {
    assert.ok(placeholderProblem(bad), bad);
  }
  assert.equal(placeholderProblem("https://quick-backup.svintok.workers.dev"), null);
  assert.equal(placeholderProblem(BACKUP_URL), null, `config.js BACKUP_URL: ${placeholderProblem(BACKUP_URL)}`);
  for (const f of SHIPPED) assert.ok(!/REPLACE/.test(read(f)), `placeholder in ${f}`);
});

test("connect-src allows exactly the BACKUP_URL origin from config.js", () => {
  const origin = new URL(BACKUP_URL).origin;
  for (const page of ["index.html", "history.html"]) {
    assert.deepEqual(csp(read(page))["connect-src"], [origin], `${page}: connect-src must be exactly ${origin}`);
  }
  assert.deepEqual(csp(read("check.html"))["connect-src"], ["'none'"]);
});

test("no inline scripts or styles, no third-party code", () => {
  for (const page of PAGES) {
    const html = read(page);
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(html), `inline script in ${page}`);
    assert.ok(!/<style/.test(html) && !/\sstyle="/.test(html), `inline style in ${page}`);
    assert.ok(!/(src|href)="(https?:)?\/\//.test(html), `remote resource in ${page}`);
  }
  for (const f of SHIPPED.filter((f) => f.endsWith(".js"))) {
    for (const [, spec] of read(f).matchAll(/(?:import|from)\s*\(?\s*"([^"]+)"/g)) {
      assert.match(spec, /^\.\/[a-z]+\.js$/, `${f} imports ${spec}`);
    }
  }
});

test("only sync.js and history.js talk to the network, and only to BACKUP_URL", () => {
  for (const f of SHIPPED.filter((f) => f.endsWith(".js"))) {
    const src = read(f);
    assert.ok(!/XMLHttpRequest|sendBeacon|WebSocket|EventSource|importScripts|eval\(|new Function/.test(src), f);
    if (/\bfetch\(/.test(src)) assert.ok(["sync.js", "history.js", "main.js", "sw.js"].includes(f), f);
  }
});

test("the editor is read-only in the markup until the note has loaded", () => {
  assert.match(read("index.html"), /<textarea id="text" readonly/);
});

test("the editor goes to history.html only from openHistory, after the save has committed", () => {
  const src = read("main.js");
  assert.equal(src.match(/location\.href\s*=/g).length, 1);
  const body = /async function openHistory\(\) \{([\s\S]*?)\n\}/.exec(src)[1];
  const lock = body.indexOf("text.readOnly = true;");
  const gate = body.indexOf("if (!(await saveTyping())) return;");
  const flush = body.indexOf("await sync?.flush()");
  const again = body.indexOf("go = await saveTyping();");
  assert.ok(lock > 0 && lock < gate, "no typing while she leaves");
  assert.ok(gate > 0, "openHistory must stop when the save did not commit");
  assert.ok(again > flush && flush > gate, "what reached the screen during the upload is committed too");
  assert.match(body, /if \(!go\) text\.readOnly = !editable;/, "staying makes the editor writable again");
  assert.ok(body.indexOf("if (!go) return;") > again);
  assert.ok(body.indexOf('location.href = "history.html"') > body.indexOf("if (!go) return;"));
  assert.ok(body.indexOf("releaseEditorLock()") > again, "the lock is kept until it is safe to leave");
  // saveTyping reports SaveQueue.settle(), which reads the screen again after
  // each commit and resolves only after it (store.test.js).
  assert.match(src, /async function saveTyping\(\) \{[\s\S]*?await saves\.settle\(\(\) => text\.value, shown\)/);
});

test("setup and restore forms use the autofill fields iOS expects", () => {
  const html = read("index.html");
  assert.equal(html.match(/autocomplete="new-password"/g).length, 2);
  assert.equal(html.match(/autocomplete="current-password"/g).length, 1);
  assert.equal(html.match(/autocomplete="username" value="Quick" readonly/g).length, 2);
});

test("name, manifest and icons", () => {
  const html = read("index.html");
  assert.ok(html.includes('<meta name="apple-mobile-web-app-title" content="Quick">'));
  assert.ok(html.includes('<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">'));
  const m = JSON.parse(read("manifest.webmanifest"));
  assert.equal(m.name, "Quick");
  assert.equal(m.short_name, "Quick");
  assert.equal(m.start_url, "./");
  assert.equal(m.scope, "./");
  const size = (f) => { const b = readFileSync(new URL(f, APP)); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
  assert.deepEqual(size("icons/apple-touch-icon.png"), [180, 180]);
  for (const icon of m.icons) {
    const [w] = icon.sizes.split("x").map(Number);
    assert.deepEqual(size(icon.src), [w, w]);
  }
});

// ---------- service worker ----------

function loadWorker() {
  const listeners = {};
  const cached = new Map();
  const cache = {
    addAll: async (reqs) => reqs.forEach((r) => cached.set(new URL(r.url, "https://quick.oakline.me/").href, "body")),
    match: async (req) => cached.get(typeof req === "string" ? req : req.url),
  };
  const self = {
    location: new URL("https://quick.oakline.me/sw.js"),
    registration: { scope: "https://quick.oakline.me/" },
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  const network = [];
  const ctx = { self, URL, Request: class { constructor(u, o) { this.url = new URL(u, self.location).href; this.cache = o?.cache; } },
    caches: { open: async () => cache, keys: async () => [], delete: async () => true },
    fetch: async (r) => { network.push(r.url); return "network"; }, Promise };
  vm.runInNewContext(read("sw.js"), ctx);
  const fire = (url, method = "GET") => {
    let responded = null;
    listeners.fetch({ request: { url, method }, respondWith: (p) => { responded = p; } });
    return responded;
  };
  return { listeners, cached, fire, network };
}

test("service worker never intercepts backup requests or non-GETs", () => {
  const sw = loadWorker();
  assert.equal(sw.fire(`${BACKUP_URL}/v1/n/${"0".repeat(32)}`), null);
  assert.equal(sw.fire(`${BACKUP_URL}/v1/n/${"0".repeat(32)}`, "PUT"), null);
  assert.equal(sw.fire("https://quick-backup.anything.workers.dev/v1/n/x/list"), null);
  assert.equal(sw.fire("https://quick.oakline.me/index.html", "POST"), null);
  assert.equal(sw.fire("https://ihormuliar.github.io/other-project/"), null);
  // Another origin is never touched, whatever its path looks like.
  assert.equal(sw.fire("https://quick-backup.anything.workers.dev/quick/index.html"), null);
});

test("service worker serves the app's own files cache-first, from a versioned cache", async () => {
  const sw = loadWorker();
  assert.match(read("sw.js"), /const CACHE = "quick-[0-9a-f]{12}";/);
  let installed;
  sw.listeners.install({ waitUntil: (p) => { installed = p; } });
  await installed;
  assert.equal(await sw.fire("https://quick.oakline.me/"), "body");
  assert.equal(await sw.fire("https://quick.oakline.me/main.js"), "body");
  assert.deepEqual(sw.network, []);
});

test("service worker caches every shipped file, and only files that exist", () => {
  const files = JSON.parse(/const FILES = (\[[\s\S]*?\]);/.exec(read("sw.js"))[1].replace(/,\s*\]/, "]"));
  for (const f of files.filter((f) => f !== "./")) assert.ok(existsSync(new URL(f, APP)), f);
  for (const f of SHIPPED.filter((f) => f !== "sw.js" && f !== "package.json")) assert.ok(files.includes(f), `${f} not cached`);
});

// ---------- deploy: origin and cache version ----------

const swFiles = () => JSON.parse(/const FILES = (\[[\s\S]*?\]);/.exec(read("sw.js"))[1].replace(/,\s*\]/, "]"))
  .filter((f) => f !== "./");

test("cache version: CACHE in sw.js is the hash of the shipped files", () => {
  const expected = cacheVersion(swFiles(), readApp);
  const actual = /const CACHE = "([^"]+)";/.exec(read("sw.js"))[1];
  assert.equal(actual, expected, `a cached file changed: set const CACHE = "${expected}"; in sw.js`);
});

test("cache version: changing any cached file changes the cache name", () => {
  const files = swFiles();
  const base = cacheVersion(files, readApp);
  for (const f of files) {
    const edited = (g) => (g === f ? Buffer.concat([readApp(g), Buffer.from(" ")]) : readApp(g));
    assert.notEqual(cacheVersion(files, edited), base, f);
  }
  assert.notEqual(cacheVersion([...files, "new.js"], (g) => (g === "new.js" ? Buffer.from("") : readApp(g))), base);
});

test("served from quick.oakline.me: CNAME for Pages, and the workflow tests before it deploys", () => {
  assert.equal(read("CNAME"), "quick.oakline.me\n");
  const wf = readFileSync(new URL("../.github/workflows/pages.yml", APP), "utf8");
  assert.ok(wf.indexOf("npm test") > 0 && wf.indexOf("npm test") < wf.indexOf("upload-pages-artifact"), "npm test must run before upload");
});

test("no page builds a navigable link with her id: the evidence is shown inside history.html", () => {
  for (const f of SHIPPED) assert.ok(!read(f).includes("/look"), `${f} mentions /look`);
  assert.ok(!/BACKUP_URL|indexedDB|location\.hash/.test(read("check.js")), "check.js reads nothing and links nothing of hers");
  assert.ok(!/id="look"/.test(read("check.html")) && !/id="look"/.test(read("history.html")));
  assert.match(read("history.html"), /id="evidence-text"/);
});
