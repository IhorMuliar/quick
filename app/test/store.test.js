import { test } from "node:test";
import assert from "node:assert/strict";
import { IDBObjectStore } from "fake-indexeddb";
import { Store, acquireEditorLock, openDB, req } from "../store.js";
import { freshIdb, loadedStore, dump, Clock, MIN, fakeLocks } from "./helpers.js";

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
  const { store } = await withNote("сейчас");
  await store.restoreVersion("давно");
  assert.equal((await store.current()).text, "давно");
  assert.equal((await ofKind(store, "version"))[0].text, "сейчас");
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
});

test("raw IndexedDB sanity: versions are indexed by kind and time", async () => {
  const { idb } = await loadedStore();
  const db = await openDB(idb);
  const names = [...db.transaction("versions").objectStore("versions").indexNames];
  assert.deepEqual(names.sort(), ["at", "kindAt"]);
  assert.equal(typeof req, "function");
});
