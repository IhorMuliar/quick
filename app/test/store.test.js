import { test } from "node:test";
import assert from "node:assert/strict";
import { IDBObjectStore } from "fake-indexeddb";
import { Store, SaveQueue, acquireEditorLock, releaseEditorLock, openDB, req, SIZE_BUDGET, KEEP_ALWAYS, RECOVERY_ALWAYS } from "../store.js";
import { freshIdb, loadedStore, dump, Clock, MIN, fakeLocks, settle } from "./helpers.js";

const kinds = async (store) => (await store.listVersions()).map((v) => v.kind).sort();
const ofKind = async (store, kind) => (await store.listVersions()).filter((v) => v.kind === kind);

// A store whose note is `text`, with versions cleared, at a fresh clock.
async function withNote(text) {
  const ctx = await loadedStore();
  await ctx.store.save(text);
  const db = await openDB(ctx.idb);
  const tx = db.transaction("versions", "readwrite");
  tx.objectStore("versions").clear();
  await new Promise((r) => { tx.oncomplete = r; });
  return ctx;
}

// Make one IndexedDB method fail for the duration of fn.
async function breaking(method, fn) {
  const original = IDBObjectStore.prototype[method];
  IDBObjectStore.prototype[method] = function () { throw new Error(`broken ${method}`); };
  try { return await fn(); } finally { IDBObjectStore.prototype[method] = original; }
}

// ---------- load ----------

test("read-only until load: save before load is refused", async () => {
  const store = new Store({ idb: freshIdb() });
  await assert.rejects(store.save("текст"), /not loaded/);
});

test("failed open shows an error and writes nothing", async () => {
  const failing = { open() { const r = { error: new Error("no db") }; setTimeout(() => r.onerror?.()); return r; } };
  const store = new Store({ idb: failing });
  await assert.rejects(store.load());
  assert.equal(store.loaded, false);
  await assert.rejects(store.save("текст"), /not loaded/);
});

test("a failed read is never treated as an empty note", async () => {
  const { store, idb } = await loadedStore();
  await store.save("Купить молоко");
  const before = await dump(idb);
  const second = new Store({ idb });
  await breaking("get", () => assert.rejects(second.load()));
  assert.equal(second.loaded, false);
  await assert.rejects(second.save(""), /not loaded/);
  assert.equal(await dump(idb), before);
});

test("opening writes nothing", async () => {
  const { store, idb, clock } = await loadedStore();
  await store.save("первая строка");
  clock.t += 10 * MIN;
  await store.save("первая строка\nвторая");
  const before = await dump(idb);
  for (let i = 0; i < 3; i++) {
    clock.t += 24 * 60 * MIN;
    const s = new Store({ idb, now: () => clock.now() });
    const { text } = await s.load();
    assert.equal(text, "первая строка\nвторая");
  }
  assert.equal(await dump(idb), before);
});

test("a fresh database loads as empty without writing a note", async () => {
  const { store } = await loadedStore();
  assert.equal(await store.current(), undefined);
  assert.deepEqual(await store.save(""), []);
  assert.equal(await store.current(), undefined);
});

// ---------- copies ----------

test("outside: a change made by another context is kept before overwriting", async () => {
  const { store: a, idb, clock } = await loadedStore();
  await a.save("исходный текст");
  const b = new Store({ idb, now: () => clock.now() });
  await b.load();
  await b.save("текст из другого окна");
  const copied = await a.save("исходный текст, дописано");
  assert.ok(copied.includes("outside"));
  assert.equal((await ofKind(a, "outside"))[0].text, "текст из другого окна");
  assert.equal((await a.current()).text, "исходный текст, дописано");
});

test("before: clearing the note keeps the old text", async () => {
  const { store } = await withNote("Список покупок на неделю");
  assert.ok((await store.save("")).includes("before"));
  assert.equal((await ofKind(store, "before"))[0].text, "Список покупок на неделю");
  assert.equal((await store.current()).text, "");
});

test("before: whitespace-only counts as blank", async () => {
  const { store } = await withNote("Хлеб");
  assert.ok((await store.save("      \n   ")).includes("before")); // longer than the old text, but blank
});

test("before: shrinking under half keeps the old text; smaller cuts do not", async () => {
  const { store } = await withNote("0123456789");
  assert.ok(!(await store.save("012345")).includes("before"));
  assert.ok((await store.save("01")).includes("before"));
  assert.equal((await ofKind(store, "before"))[0].text, "012345");
});

test("version: copied when none exists, then only after 5 minutes", async () => {
  const { store, clock } = await withNote("один");
  assert.ok((await store.save("один два")).includes("version"));
  clock.t += 4 * MIN;
  assert.ok(!(await store.save("один два три")).includes("version"));
  clock.t += 1 * MIN;
  assert.ok((await store.save("один два три четыре")).includes("version"));
  assert.deepEqual((await ofKind(store, "version")).map((v) => v.text), ["один два три", "один"]);
});

test("version: a future-dated newest version does not block new ones", async () => {
  const { store, clock } = await withNote("один");
  clock.t += 24 * 60 * MIN;
  await store.addVersion("version", "из будущего");
  clock.t -= 24 * 60 * MIN;
  assert.ok((await store.save("один два")).includes("version"));
});

test("version: not copied when identical to the newest version or blank", async () => {
  const { store, clock } = await withNote("один");
  await store.addVersion("version", "один");
  clock.t += 10 * MIN;
  assert.ok(!(await store.save("один два")).includes("version"));
  const blankCtx = await withNote(" ");
  assert.ok(!(await blankCtx.store.save("текст")).includes("version"));
});

test("daily: first save of each day keeps the old text", async () => {
  const { store, clock } = await withNote("утро");
  assert.ok((await store.save("утро, день")).includes("daily"));
  clock.t += 60 * MIN;
  assert.ok(!(await store.save("утро, день, вечер")).includes("daily"));
  clock.t += 24 * 60 * MIN;
  assert.ok((await store.save("новый день")).includes("daily"));
  assert.deepEqual((await ofKind(store, "daily")).map((v) => v.text), ["утро, день, вечер", "утро"]);
});

test("remote: taking the backup's text keeps the local text first", async () => {
  const { store } = await withNote("на телефоне");
  await store.adoptRemote("из копии", "на телефоне", "key1");
  assert.equal((await store.current()).text, "из копии");
  assert.equal((await ofKind(store, "remote"))[0].text, "на телефоне");
  const sync = await store.getMeta("sync");
  assert.equal(sync.lastServerKey, "key1");
  assert.equal(sync.syncedText, "из копии");
  assert.equal(sync.dirty, false);
});

test("conflict: addVersion keeps a text without touching the note", async () => {
  const { store } = await withNote("на телефоне");
  await store.addVersion("conflict", "другое устройство");
  assert.equal((await store.current()).text, "на телефоне");
  assert.deepEqual(await kinds(store), ["conflict"]);
});

test("restoring a version keeps the current text as a version first", async () => {
  const { store, clock } = await withNote("сейчас");
  await store.addVersion("version", "раньше");
  clock.t += MIN; // a recent version would normally suppress the timed copy
  await store.restoreVersion("давно");
  assert.equal((await store.current()).text, "давно");
  assert.equal((await ofKind(store, "version"))[0].text, "сейчас");
});

test("restoring a version goes through the normal save: a big shrink keeps `before`, the backup is marked behind", async () => {
  const { store } = await withNote("длинный текст, который сейчас в заметке");
  await store.setMeta("sync", { lastServerKey: "k", syncedText: "длинный текст, который сейчас в заметке", dirty: false });
  const copied = await store.restoreVersion("коротко");
  assert.ok(copied.includes("before") && copied.includes("version"));
  assert.equal((await store.getMeta("sync")).dirty, true);
});

test("taking the backup's text is refused if the note changed meanwhile", async () => {
  const { store } = await withNote("на телефоне");
  await assert.rejects(store.adoptRemote("из копии", "что-то другое", "key1"), /changed/);
  assert.equal((await store.current()).text, "на телефоне");
});

// ---------- one transaction ----------

test("a failed copy aborts the save and keeps current", async () => {
  const { store } = await withNote("важный текст, который нельзя потерять");
  await breaking("add", () => assert.rejects(store.save("")));
  assert.equal((await store.current()).text, "важный текст, который нельзя потерять");
});

test("a save marks the backup dirty in the same transaction", async () => {
  const { store } = await withNote("один");
  await store.setMeta("sync", { lastServerKey: null, syncedText: "один", dirty: false, lastOkAt: 0 });
  await store.save("один два");
  assert.equal((await store.getMeta("sync")).dirty, true);
});

test("writes to the note ask for strict durability", async () => {
  const { store } = await withNote("один");
  const seen = [];
  const real = store.db.transaction.bind(store.db);
  store.db.transaction = (stores, mode, opts) => { seen.push([[].concat(stores).join(","), mode, opts?.durability]); return real(stores, mode, opts); };
  await store.save("один два");
  await store.setMeta("sync", {});
  await store.markSynced("один два", "k", 1);
  await store.current();
  const noteWrites = seen.filter(([s, m]) => s.includes("note") && m === "readwrite");
  assert.ok(noteWrites.length >= 2);
  assert.ok(noteWrites.every(([, , d]) => d === "strict"), JSON.stringify(seen));
});

// ---------- setup and restore commit ----------

const KEY = { id: "0".repeat(32), writeToken: "1".repeat(64), device: "d" };

test("connect: a blank note takes the copy's text; key, note and sync state land together", async () => {
  const { store, idb } = await loadedStore();
  const r = await store.connect(KEY, { text: "из копии", key: "k1", savedAt: 5 });
  assert.deepEqual(r, { text: "из копии", conflict: false });
  const again = new Store({ idb });
  await again.load();
  assert.equal((await again.current()).text, "из копии");
  assert.deepEqual(await again.getMeta("key"), KEY);
  const sync = await again.getMeta("sync");
  assert.equal(sync.lastServerKey, "k1");
  assert.equal(sync.syncedText, "из копии");
  assert.equal(sync.syncedAt, 5);
  assert.equal(sync.dirty, false);
});

test("connect: a non-blank note stays, the copy's text is kept as `conflict`", async () => {
  const { store } = await withNote("на телефоне");
  const r = await store.connect(KEY, { text: "из копии", key: "k1", savedAt: 5 });
  assert.deepEqual(r, { text: "на телефоне", conflict: true });
  assert.equal((await store.current()).text, "на телефоне");
  assert.equal((await ofKind(store, "conflict"))[0].text, "из копии");
  assert.equal((await store.getMeta("sync")).dirty, true);
});

test("connect is atomic: a failure part-way writes neither key, sync state nor note", async () => {
  const { store, idb } = await loadedStore();
  const before = await dump(idb);
  const original = IDBObjectStore.prototype.put;
  let calls = 0;
  IDBObjectStore.prototype.put = function (...a) { if (++calls === 3) throw new Error("killed"); return original.apply(this, a); };
  try {
    await assert.rejects(store.connect(KEY, { text: "из копии", key: "k1", savedAt: 5 }));
  } finally { IDBObjectStore.prototype.put = original; }
  assert.equal(calls, 3);
  assert.equal(await dump(idb), before);
  assert.equal(await store.getMeta("key"), undefined);
});

test("recoverCurrent writes the note back only while it is missing, never blank", async () => {
  const { store } = await loadedStore();
  await store.setMeta("sync", { lastServerKey: "k0", syncedText: "x", dirty: false });
  await assert.rejects(store.recoverCurrent("  ", {}), /blank/);
  await store.recoverCurrent("вернула", { lastServerKey: "k1", dirty: false });
  assert.equal((await store.current()).text, "вернула");
  assert.equal((await store.getMeta("sync")).lastServerKey, "k1");
  await assert.rejects(store.recoverCurrent("другое", {}), /changed/);
  assert.equal((await store.current()).text, "вернула");
});

test("settleConflict keeps the other text and takes only that key off the queue, together", async () => {
  const { store } = await withNote("моё");
  await store.setMeta("sync", { pendingConflict: "k9", pendingConflicts: [{ key: "k8", uploaded: { length: 3, blank: false } }] });
  await store.markSynced("моё", "k10", 5, { key: "k7", uploaded: { length: 3, blank: false } });
  assert.deepEqual((await store.getMeta("sync")).pendingConflicts.map((c) => c.key), ["k9", "k8", "k7"]);
  await store.settleConflict("k8", "чужое");
  assert.equal((await ofKind(store, "conflict"))[0].text, "чужое");
  const sync = await store.getMeta("sync");
  assert.equal(sync.pendingConflict, null);
  assert.deepEqual(sync.pendingConflicts.map((c) => c.key), ["k9", "k7"]);
});

// ---------- leaving the editor ----------

test("leaving for history: a failed save (quota) blocks it, and the text on screen is kept and retried", async () => {
  const { store, idb } = await withNote("сохранено раньше");
  const failures = [];
  const saves = new SaveQueue(store, { onFailed: (e) => failures.push(e.name) });
  const quota = () => { throw Object.assign(new Error("full"), { name: "QuotaExceededError" }); };
  const realSave = store.save.bind(store);
  store.save = quota;
  await saves.request("сохранено раньше и новое");          // typing whose save failed
  assert.equal(saves.failed, true);
  // Holding the top arrow now: the save is tried again and fails again, so stay.
  assert.equal(await saves.settle("сохранено раньше и новое", "сохранено раньше"), false);
  assert.deepEqual(failures, ["QuotaExceededError", "QuotaExceededError"]);
  assert.equal((await new Store({ idb }).load()).text, "сохранено раньше");
  // Space is back: leaving saves first, and only says yes once it is committed.
  store.save = realSave;
  assert.equal(await saves.settle("сохранено раньше и новое", "сохранено раньше"), true);
  assert.equal(saves.failed, false);
  assert.equal((await new Store({ idb }).load()).text, "сохранено раньше и новое");
});

test("leaving for history waits for the commit of typing that is still being saved", async () => {
  const { store, idb } = await withNote("а");
  const saves = new SaveQueue(store);
  let release;
  const realSave = store.save.bind(store);
  store.save = async (t) => { await new Promise((r) => { release = r; }); return realSave(t); };
  saves.request("аб");
  let left = null;
  const leaving = saves.settle("абв", "а").then((ok) => { left = ok; });
  await settle();
  assert.equal(left, null, "must not leave before IndexedDB has committed");
  release();
  await settle();
  release?.();
  await leaving;
  assert.equal(left, true);
  assert.equal((await new Store({ idb }).load()).text, "абв");
});

// A save that waits until `gate()` lets it go; `fail` makes the next one reject.
function slowSaves(store) {
  const realSave = store.save.bind(store);
  const ctl = { waiting: [], fail: false, gate: () => new Promise((r) => ctl.waiting.push(r)) };
  store.save = async (t) => {
    await ctl.gate();
    if (ctl.fail) throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
    return realSave(t);
  };
  ctl.release = async () => { while (ctl.waiting.length) ctl.waiting.shift()(); await settle(); };
  return ctl;
}

test("leaving for history: typing during the save is saved too; if that save fails, she stays", async () => {
  const { store, idb } = await withNote("а");
  const saves = new SaveQueue(store);
  const ctl = slowSaves(store);
  let screen = "аб";
  let left = null;
  const leaving = saves.settle(() => screen, "а").then((ok) => { left = ok; });
  await settle();
  screen = "абв";                   // typed while "аб" was being committed
  ctl.fail = false;
  await ctl.release();              // "аб" commits
  assert.equal(left, null, "must not leave while newer typing is only on screen");
  ctl.fail = true;
  await ctl.release();              // "абв" fails
  await leaving;
  assert.equal(left, false);
  assert.equal(saves.failed, true);
  assert.equal((await new Store({ idb }).load()).text, "аб");
});

test("leaving for history: typing during the save is committed before she may go", async () => {
  const { store, idb } = await withNote("а");
  const saves = new SaveQueue(store);
  const ctl = slowSaves(store);
  let screen = "аб";
  let left = null;
  const leaving = saves.settle(() => screen, "а").then((ok) => { left = ok; });
  await settle();
  screen = "абв";
  await ctl.release();
  assert.equal(left, null);
  await ctl.release();
  await leaving;
  assert.equal(left, true);
  assert.equal((await new Store({ idb }).load()).text, "абв");
});

test("leaving with only the text the app showed (nothing typed) writes nothing and may go", async () => {
  const { store, idb } = await withNote("показано");
  const before = await dump(idb);
  const saves = new SaveQueue(store);
  assert.equal(await saves.settle("показано", "показано"), true);
  assert.equal(await dump(idb), before);
});

// ---------- pruning ----------

test("prune keeps the newest 100 versions and 30 dailies", async () => {
  const { store, clock } = await withNote("текст");
  for (let i = 0; i < 104; i++) { clock.t += 1; await store.addVersion("version", `v${i}`); }
  for (let i = 0; i < 34; i++) { clock.t += 1; await store.addVersion("daily", `d${i}`); }
  for (let i = 0; i < 120; i++) { clock.t += 1; await store.addVersion("before", `b${i}`); }
  clock.t += 24 * 60 * MIN;
  await store.save("текст 2"); // writes a version and a daily, then prunes
  const v = await ofKind(store, "version"), d = await ofKind(store, "daily");
  assert.equal(v.length, 100);
  assert.equal(d.length, 30);
  assert.equal(v[0].text, "текст");          // the one just written survives
  assert.equal(v.at(-1).text, "v5");         // oldest five went
  assert.equal((await ofKind(store, "before")).length, 120); // other kinds are never pruned
});

test("prune also keeps local history within a size budget, but never the newest few", async () => {
  const { store, clock } = await withNote("текст");
  const big = "я".repeat(Math.ceil(SIZE_BUDGET / 3));
  for (let i = 0; i < 8; i++) { clock.t += 1; await store.addVersion("version", `${i}${big}`); }
  for (let i = 0; i < 3; i++) { clock.t += 1; await store.addVersion("before", big); }
  await store.prune("version");
  const v = await ofKind(store, "version");
  assert.equal(v.length, KEEP_ALWAYS); // over budget after 3, but the newest 5 always stay
  assert.deepEqual(v.map((x) => x.text[0]), ["7", "6", "5", "4", "3"]);
  assert.equal((await ofKind(store, "before")).length, 3); // never pruned

  const small = await withNote("текст");
  for (let i = 0; i < 20; i++) { small.clock.t += 1; await small.store.addVersion("version", `${i}`.padEnd(SIZE_BUDGET / 10, "я")); }
  await small.store.prune("version");
  assert.equal((await ofKind(small.store, "version")).length, 10); // the newest ten fit the budget
});

test("recovery copies from repeated wipes: each text kept once, bounded by the size budget, newest 3 always kept", async () => {
  const { store, clock, idb } = await loadedStore();
  const wipe = async () => {
    const db = await openDB(idb);
    const tx = db.transaction("note", "readwrite");
    tx.objectStore("note").delete("current");
    await new Promise((r) => { tx.oncomplete = r; });
    db.close();
  };
  for (const t of ["А", "Б", "А", "Б", "А"]) {
    clock.t += 1;
    await store.recoverCurrent("заметка", {}, [{ kind: "recovery", text: t }]);
    await wipe();
  }
  assert.deepEqual((await ofKind(store, "recovery")).map((v) => v.text).sort(), ["А", "Б"]);
  await store.addVersion("recovery", "Б");
  assert.equal((await ofKind(store, "recovery")).length, 2);
  // Big full-note copies count in the budget: the oldest go, never the newest 3.
  assert.equal(RECOVERY_ALWAYS, 3);
  const big = "я".repeat(Math.ceil(SIZE_BUDGET / 3));
  for (let i = 0; i < 5; i++) {
    clock.t += 1;
    await store.recoverCurrent("заметка", {}, [{ kind: "recovery", text: `${i}${big}` }]);
    await wipe();
  }
  assert.deepEqual((await ofKind(store, "recovery")).map((v) => v.text[0]), ["4", "3", "2"]);
  const small = await loadedStore();
  for (let i = 0; i < 12; i++) { small.clock.t += 1; await small.store.addVersion("recovery", `${i}`.padEnd(SIZE_BUDGET / 10, "я")); }
  assert.equal((await ofKind(small.store, "recovery")).length, 10); // the newest ten fit the budget
});

test("prune is skipped while any version is future-dated", async () => {
  const { store, clock } = await withNote("текст");
  await store.addVersion("version", "из будущего");
  const future = clock.t;
  clock.t -= 60 * MIN; // the clock went back
  for (let i = 0; i < 101; i++) await store.addVersion("version", `v${i}`);
  await store.prune("version");
  assert.equal((await ofKind(store, "version")).length, 102);
  clock.t = future + 1;
  await store.prune("version");
  assert.equal((await ofKind(store, "version")).length, 100);
});

// ---------- wipe guard ----------

test("wipe guard: note gone but history present loads the newest version and never writes blank", async () => {
  const { store, idb, clock } = await withNote("старое");
  clock.t += 10 * MIN;
  await store.save("новее"); // copies "старое" as version + daily
  await store.addVersion("before", "самое новое");
  const db = await openDB(idb);
  const tx = db.transaction("note", "readwrite");
  tx.objectStore("note").delete("current");
  await new Promise((r) => { tx.oncomplete = r; });

  const again = new Store({ idb, now: () => clock.now() });
  const loaded = await again.load();
  assert.equal(loaded.recovered, true);
  assert.equal(loaded.text, "самое новое");
  assert.deepEqual(await again.save(""), []);
  assert.equal(await again.current(), undefined);
  await again.save("самое новое!");
  assert.equal((await again.current()).text, "самое новое!");
});

test("wipe guard: note gone but meta present is recovered, not fresh", async () => {
  const { store, idb } = await loadedStore();
  await store.setMeta("sync", { dirty: false });
  const loaded = await new Store({ idb }).load();
  assert.equal(loaded.recovered, true);
});

// ---------- lock ----------

test("one editor per storage: the second context gets no lock", async () => {
  const locks = fakeLocks();
  assert.equal(await acquireEditorLock(locks), true);
  assert.equal(await acquireEditorLock(locks), false);
  assert.equal(await acquireEditorLock(undefined), false);
  releaseEditorLock(); // leaving for the versions page hands the lock over
  await settle();
  assert.equal(await acquireEditorLock(locks), true);
});

test("raw IndexedDB sanity: versions are indexed by kind and time", async () => {
  const { idb } = await loadedStore();
  const db = await openDB(idb);
  const names = [...db.transaction("versions").objectStore("versions").indexNames];
  assert.deepEqual(names.sort(), ["at", "kindAt"]);
  assert.equal(typeof req, "function");
});
