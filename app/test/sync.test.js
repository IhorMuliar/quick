import { test } from "node:test";
import assert from "node:assert/strict";
import { Sync, findBackup, connect, restoreToCopy, listBackup, putText, behindDays, launchMode, keyTime, isNewer,
  DEBOUNCE, MAX_WAIT, MAX_BACKOFF, NOTICE_AFTER } from "../sync.js";
import { open, seal } from "../crypto.js";
import { Store } from "../store.js";
import { loadedStore, freshIdb, mockWorker, testKeys, dump, Clock, BASE, MIN, settle } from "./helpers.js";
import { openDB, pendingConflicts } from "../store.js";

const PW = "test password, long enough!";

// A phone with a set-up key. `text` is saved locally first.
async function phone(worker, clock, { text = "", idb = freshIdb(), password = PW, sync } = {}) {
  const { store } = await loadedStore(idb, clock);
  const keys = { ...(await testKeys(password)) };
  await store.setMeta("key", keys);
  await store.setMeta("sync", sync ?? { lastServerKey: null, syncedText: "", dirty: false, lastOkAt: clock.now() });
  if (text) await store.save(text);
  const notices = [], remote = [];
  const s = new Sync({ store, keys, baseUrl: BASE, fetch: worker.fetch, clock,
    onNotice: (n) => notices.push(n), onRemoteText: (t) => remote.push(t) });
  return { store, sync: s, keys, notices, remote };
}

async function decryptPut(keys, req) {
  return (await open(keys.encKey, keys.id, req.body)).text;
}

async function typeAndSave(p, text) {
  p.sync.typing();
  await p.store.save(text);
  p.sync.changed();
}

// ---------- when uploads happen ----------

test("debounce: one upload 2 s after the last input", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock);
  await typeAndSave(p, "К");
  await clock.advance(1000);
  await typeAndSave(p, "Ку");
  await clock.advance(DEBOUNCE - 1);
  assert.equal(w.puts().length, 0);
  await clock.advance(1);
  assert.equal(w.puts().length, 1);
  assert.equal(await decryptPut(p.keys, w.puts()[0]), "Ку");
  assert.equal((await p.store.getMeta("sync")).dirty, false);
});

test("nonstop typing uploads every 20 s", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock);
  const start = clock.now();
  let t = "";
  for (let i = 0; i < 25; i++) { t += "а"; await typeAndSave(p, t); await clock.advance(1000); }
  assert.equal(w.puts().length, 1);
  assert.equal(w.puts()[0].at, start + MAX_WAIT);
});

test("hide flush uploads at once, with keepalive only up to 64 KiB", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock);
  await typeAndSave(p, "короткая");
  await p.sync.flush();
  assert.equal(w.puts().length, 1);
  assert.equal(w.puts()[0].keepalive, true);
  await typeAndSave(p, "я".repeat(20000)); // 40 KB of UTF-8 pads to 64 KiB: over the limit
  await p.sync.flush();
  assert.equal(w.puts()[1].keepalive, false);
});

test("nothing to upload: no request", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock);
  await p.sync.flush();
  assert.equal(w.log.length, 0);
});

test("one request in flight; a second upload waits and then sends the newest text", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock);
  let inFlight = 0, most = 0;
  const slow = p.sync.fetch;
  p.sync.fetch = async (...a) => { inFlight++; most = Math.max(most, inFlight); await settle(); try { return await slow(...a); } finally { inFlight--; } };
  await p.store.save("один");
  const first = p.sync.upload();
  await p.store.save("один два");
  await p.sync.upload();
  await first;
  await settle();
  assert.equal(most, 1);
  assert.equal(await decryptPut(p.keys, w.puts().at(-1)), "один два");
});

// ---------- failures ----------

test("offline: local is untouched, retries back off up to 5 minutes, then succeed", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock);
  await typeAndSave(p, "без интернета");
  w.state.offline = true;
  await clock.advance(DEBOUNCE);
  const attempts = () => w.log.filter((r) => r.method === "PUT").length;
  assert.equal(attempts(), 1);
  await clock.advance(60 * MIN);
  const n = attempts();
  assert.ok(n > 3 && n < 20, `attempts: ${n}`);
  assert.equal(p.sync.backoff, MAX_BACKOFF);
  assert.equal((await p.store.current()).text, "без интернета");
  assert.equal((await p.store.getMeta("sync")).dirty, true);
  w.state.offline = false;
  await clock.advance(MAX_BACKOFF);
  const sync = await p.store.getMeta("sync");
  assert.equal(sync.dirty, false);
  assert.equal(sync.syncedText, "без интернета");
  assert.equal(p.sync.backoff, 0);
});

test("server errors (503, 403) are failures that never touch the note", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock);
  await p.store.save("текст");
  w.state.failPuts = 1;
  await p.sync.upload();
  assert.equal((await p.store.getMeta("sync")).dirty, true);
  // Someone else claimed this id with another token.
  const other = await phone(w, clock, { password: PW });
  other.keys.writeToken = "f".repeat(64);
  other.sync.keys = other.keys;
  await p.sync.upload(); // succeeds, claims the id
  await other.store.save("чужое");
  await other.sync.upload();
  assert.equal((await other.store.getMeta("sync")).dirty, true);
  assert.equal((await other.store.current()).text, "чужое");
});

// ---------- launch ----------

test("launch: head equals lastServerKey → uploads only if dirty", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "один" });
  await p.sync.upload();
  assert.equal(w.puts().length, 1);
  await p.sync.check();
  assert.equal(w.puts().length, 1);
  await p.store.save("один два");
  await p.sync.check();
  assert.equal(w.puts().length, 2);
});

test("launch: head newer and nothing typed → fast-forward, keeping local as `remote`", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const idbA = freshIdb();
  const a = await phone(w, clock, { text: "с телефона", idb: idbA });
  await a.sync.upload();
  // Another device (same password) adds a newer version.
  clock.t += MIN;
  const b = await phone(w, clock);
  b.store.save("с телефона\nс планшета");
  await settle();
  await b.sync.upload({ force: true, parent: (await a.store.getMeta("sync")).lastServerKey });
  // A launches again.
  const a2 = await phone(w, clock, { idb: idbA, sync: await a.store.getMeta("sync") });
  await a2.sync.check();
  assert.equal((await a2.store.current()).text, "с телефона\nс планшета");
  assert.deepEqual(a2.remote, ["с телефона\nс планшета"]);
  const kept = (await a2.store.listVersions()).filter((v) => v.kind === "remote");
  assert.equal(kept[0].text, "с телефона");
  assert.equal(w.puts().length, 2); // fast-forward uploads nothing
});

test("launch: head newer but she typed → conflict, local stays, both on the server", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const idbA = freshIdb();
  const a = await phone(w, clock, { text: "общий", idb: idbA });
  await a.sync.upload();
  clock.t += MIN;
  const b = await phone(w, clock);
  await b.store.save("общий + планшет");
  await b.sync.upload({ force: true, parent: (await a.store.getMeta("sync")).lastServerKey });
  await a.store.save("общий + телефон"); // typed offline before the check
  await a.sync.check();
  assert.equal((await a.store.current()).text, "общий + телефон");
  const conflict = (await a.store.listVersions()).filter((v) => v.kind === "conflict");
  assert.equal(conflict[0].text, "общий + планшет");
  assert.ok(a.notices.includes("conflict"));
  const texts = await Promise.all(w.versions(a.keys.id).map(async (k) => {
    const env = w.notes.get(a.keys.id).versions.get(k);
    return (await open(a.keys.encKey, a.keys.id, env)).text;
  }));
  assert.deepEqual(texts, ["общий + телефон", "общий + планшет", "общий"]);
});

test("launch: typing while the head is fetched is never replaced", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const idbA = freshIdb();
  const a = await phone(w, clock, { text: "один", idb: idbA });
  await a.sync.upload();
  clock.t += MIN;
  const b = await phone(w, clock);
  await b.store.save("один + другое");
  await b.sync.upload({ force: true, parent: (await a.store.getMeta("sync")).lastServerKey });
  const real = a.sync.fetch;
  a.sync.fetch = async (...args) => { a.sync.typing(); return real(...args); }; // she types during the request
  await a.sync.check();
  assert.equal((await a.store.current()).text, "один");
  assert.deepEqual(a.remote, []);
  assert.equal((await a.store.listVersions()).find((v) => v.kind === "conflict").text, "один + другое");
});

test("launch: an older head (rollback) is a conflict, never a fast-forward", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const a = await phone(w, clock, { text: "версия 1" });
  await a.sync.upload();
  clock.t += MIN;
  await a.store.save("версия 1 и 2");
  await a.sync.upload();
  w.dropNewest(a.keys.id, 1); // the server lost the newest copy
  await a.sync.check();
  assert.equal((await a.store.current()).text, "версия 1 и 2");
  assert.equal((await a.store.listVersions()).find((v) => v.kind === "conflict").text, "версия 1");
  const head = w.versions(a.keys.id)[0];
  assert.equal(await decryptPut(a.keys, { body: w.notes.get(a.keys.id).versions.get(head) }), "версия 1 и 2");
});

test("launch: 404 uploads local text (this phone's own setup), and nothing when empty", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const empty = await phone(w, clock);
  await empty.sync.check();
  assert.equal(w.puts().length, 0);
  const p = await phone(w, clock, { text: "первая запись" });
  await p.sync.check();
  assert.equal(w.puts().length, 1);
});

test("PUT reports a conflict → the other text is kept here as `conflict`", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const a = await phone(w, clock, { text: "А" });
  await a.sync.upload();
  const b = await phone(w, clock);
  await b.store.save("Б");
  await b.sync.upload({ force: true, parent: (await a.store.getMeta("sync")).lastServerKey });
  await a.store.save("А2");
  await a.sync.upload();
  assert.equal((await a.store.listVersions()).find((v) => v.kind === "conflict").text, "Б");
});

// ---------- big deletions ----------

test("Quick-Keep: before a blank upload, the previous text is re-uploaded marked -k", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "длинный список дел на неделю" });
  await p.sync.upload();
  await p.store.save("");
  await p.sync.upload();
  const [, keep, cleared] = w.puts();
  assert.equal(keep.headers["quick-keep"], "1");
  assert.equal(await decryptPut(p.keys, keep), "длинный список дел на неделю");
  assert.equal(cleared.headers["quick-keep"], undefined);
  assert.equal(await decryptPut(p.keys, cleared), "");
  assert.ok(w.versions(p.keys.id)[1].endsWith("-k"));
});

test("Quick-Keep: also before halving, but not for small cuts", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "0123456789" });
  await p.sync.upload();
  await p.store.save("01234567");
  await p.sync.upload();
  assert.equal(w.puts().length, 2);
  await p.store.save("012");
  await p.sync.upload();
  assert.equal(w.puts().length, 4);
  assert.equal(w.puts()[2].headers["quick-keep"], "1");
});

// ---------- new phone and key loss ----------

test("restore: 404 is reported and never creates anything", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const r = await findBackup({ keys: await testKeys("never used password!!"), baseUrl: BASE, fetch: w.fetch });
  assert.equal(r.found, false);
  assert.equal(w.puts().length, 0);
});

test("restore: finds and decrypts the newest version", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "мои записи" });
  await p.sync.upload();
  const r = await findBackup({ keys: await testKeys(PW), baseUrl: BASE, fetch: w.fetch });
  assert.equal(r.found, true);
  assert.equal(r.text, "мои записи");
});

test("restore: an unreadable head falls back to an older version", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "старая, но целая" });
  await p.sync.upload();
  clock.t += MIN;
  await p.store.save("новая");
  await p.sync.upload();
  const head = w.versions(p.keys.id)[0];
  w.notes.get(p.keys.id).versions.get(head)[40] ^= 1; // damage it
  const puts = w.puts().length;
  const r = await findBackup({ keys: await testKeys(PW), baseUrl: BASE, fetch: w.fetch });
  assert.equal(r.text, "старая, но целая");
  assert.notEqual(r.key, head);
  assert.equal(w.puts().length, puts); // restoring only reads
});

test("key loss: editing continues, backup pauses; re-entering the password keeps local text", async () => {
  assert.equal(launchMode({ locked: true, key: undefined, text: "записи", recovered: false }), "paused");
  assert.equal(launchMode({ locked: true, key: undefined, text: "", recovered: true }), "paused");
  assert.equal(launchMode({ locked: true, key: undefined, text: "", recovered: false }), "setup");
  assert.equal(launchMode({ locked: true, key: {}, text: "", recovered: false }), "sync");
  assert.equal(launchMode({ locked: false, key: {}, text: "x", recovered: false }), "read-only");

  const clock = new Clock(), w = mockWorker(clock);
  const idb = freshIdb();
  const p = await phone(w, clock, { text: "до потери ключа", idb });
  await p.sync.upload();
  // The key record is lost; she keeps typing with no network use.
  const store = new Store({ idb, now: () => clock.now() });
  await store.load();
  await store.setMeta("key", undefined);
  const before = w.log.length;
  await store.save("до потери ключа, и после");
  assert.equal(w.log.length, before);
  // She re-enters the password: the copy is found, her newer text stays.
  const r = await connect({ password: PW, store, baseUrl: BASE, fetch: w.fetch, device: "dev1", iterations: 1000 });
  assert.equal(r.result, "restored");
  assert.equal(r.text, "до потери ключа, и после");
  assert.equal((await store.listVersions()).find((v) => v.kind === "conflict").text, "до потери ключа"); // both kept
  const s = new Sync({ store, keys: await store.getMeta("key"), baseUrl: BASE, fetch: w.fetch, clock });
  await s.check();
  assert.equal((await store.current()).text, "до потери ключа, и после");
  assert.equal(await decryptPut(p.keys, w.puts().at(-1)), "до потери ключа, и после");
});

// ---------- the network sees only ciphertext ----------

test("nothing sent to the network is plaintext: not the note, not the password", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const secrets = ["Позвонить маме в субботу", "маме", "Стоматолог — четверг", "Стоматолог", PW];
  const a = await phone(w, clock, { text: "Позвонить маме в субботу" });
  await a.sync.upload();
  await a.store.save("Позвонить маме в субботу\nСтоматолог — четверг");
  await a.sync.flush();
  await a.store.save("");
  await a.sync.upload();
  await findBackup({ keys: await testKeys(PW), baseUrl: BASE, fetch: w.fetch });
  await a.sync.check();
  assert.ok(w.puts().length >= 4);
  for (const r of w.log) {
    const parts = [r.url, JSON.stringify(r.headers)];
    if (r.body) {
      assert.ok(r.body instanceof Uint8Array);
      assert.equal(r.body[0], 1);
      const padded = r.body.length - 29;
      assert.ok(padded >= 16384 && (padded & (padded - 1)) === 0, "padded size bucket");
      parts.push(Buffer.from(r.body).toString("utf8"), Buffer.from(r.body).toString("latin1"));
    }
    for (const part of parts) {
      for (const s of secrets) assert.equal(part.includes(s), false, `leaked ${s} in ${r.method} ${r.url}`);
    }
    // The write token only ever travels in the Authorization header.
    assert.equal(r.url.includes(a.keys.writeToken), false);
  }
  // Every request goes to the backup Worker, nowhere else.
  assert.ok(w.log.every((r) => r.url.startsWith(`${BASE}/v1/n/${a.keys.id}`)));
});

// ---------- the 3-day notice ----------

test("behind notice: only when unsynced for 3+ days", () => {
  const now = 1_000 * NOTICE_AFTER;
  const day = 24 * 60 * MIN;
  assert.equal(behindDays({ dirty: true, syncedText: "", lastOkAt: now - 2 * day }, "x", now), 0);
  assert.equal(behindDays({ dirty: true, syncedText: "", lastOkAt: now - 5 * day }, "x", now), 5);
  assert.equal(behindDays({ dirty: false, syncedText: "x", lastOkAt: now - 9 * day }, "x", now), 0);
  assert.equal(behindDays(undefined, "x", now), 0);
});

test("keys sort newest first and decode to server time", () => {
  const k = (ms) => `${String(9_999_999_999_999 - ms).padStart(13, "0")}-0000000000000001`;
  assert.equal(keyTime(k(1_700_000_000_000)), 1_700_000_000_000);
  assert.ok(k(2_000_000_000_000) < k(1_000_000_000_000));
  assert.equal(typeof seal, "function");
});

// ---------- partial wipe: never a blank upload ----------

async function deleteCurrent(idb) {
  const db = await openDB(idb);
  const tx = db.transaction("note", "readwrite");
  tx.objectStore("note").delete("current");
  await new Promise((r) => { tx.oncomplete = r; });
  db.close();
}

// A phone that synced `text`, then lost only its `current` record.
async function wiped(w, clock, text) {
  const idb = freshIdb();
  const p = await phone(w, clock, { text, idb });
  await p.sync.upload();
  await deleteCurrent(idb);
  const again = await phone(w, clock, { idb, sync: await p.store.getMeta("sync") });
  assert.equal(await again.store.current(), undefined);
  return { ...again, idb };
}

test("partial wipe: hiding the app before the check uploads nothing", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await wiped(w, clock, "мои записи");
  const puts = w.puts().length;
  await p.sync.flush();
  await p.sync.upload({ force: true });
  assert.equal(w.puts().length, puts);
});

test("partial wipe: the check rebuilds the note from the backup's head and uploads nothing blank", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await wiped(w, clock, "мои записи");
  const puts = w.puts().length;
  await p.sync.check();
  assert.equal((await p.store.current()).text, "мои записи");
  assert.deepEqual(p.remote, ["мои записи"]);
  await p.sync.flush();
  assert.equal(w.puts().length, puts);
  for (const r of w.puts()) assert.notEqual((await decryptPut(p.keys, r)).trim(), "");
});

test("partial wipe offline: nothing is uploaded until the check can run", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await wiped(w, clock, "мои записи");
  const puts = w.puts().length;
  w.state.offline = true;
  await p.sync.check();
  await p.sync.flush();
  await clock.advance(10 * MIN);
  assert.equal(await p.store.current(), undefined);
  w.state.offline = false;
  await clock.advance(MAX_BACKOFF);
  assert.equal((await p.store.current()).text, "мои записи");
  assert.equal(w.puts().length, puts);
});

test("partial wipe with the server empty: rebuilt from the last synced text, which is uploaded", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await wiped(w, clock, "мои записи");
  w.notes.clear();
  await p.sync.check();
  assert.equal((await p.store.current()).text, "мои записи");
  assert.equal(await decryptPut(p.keys, w.puts().at(-1)), "мои записи");
});

// Another device (same password) puts `text` on top, sealed with any savedAt.
async function otherDevicePuts(w, keys, text, savedAt) {
  return putText({ keys, base: `${BASE}/v1/n/${keys.id}`, fetch: w.fetch, text, savedAt, parent: w.head(keys.id) });
}
const kept = async (store, kind) => (await store.listVersions()).filter((v) => v.kind === kind).map((v) => v.text).sort();

test("partial wipe, fail-closed: a head whose sealed savedAt is not a number is not taken, but kept", async () => {
  for (const savedAt of ["99999999999999", undefined, null, Number.NaN.toString()]) {
    const clock = new Clock(), w = mockWorker(clock);
    const p = await wiped(w, clock, "мои записи");
    clock.t += MIN;
    await otherDevicePuts(w, p.keys, "текст без даты", savedAt);
    await p.sync.check();
    assert.equal((await p.store.current()).text, "мои записи", String(savedAt));
    assert.deepEqual(await kept(p.store, "conflict"), ["текст без даты"], "kept once, not twice");
  }
});

test("partial wipe, fail-closed: without a numeric syncedAt even a newer head is kept aside, not taken", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const idb = freshIdb();
  const first = await phone(w, clock, { text: "мои записи", idb });
  await first.sync.upload();
  await deleteCurrent(idb);
  const { syncedAt, ...rest } = await first.store.getMeta("sync");
  assert.equal(typeof syncedAt, "number");
  const p = await phone(w, clock, { idb, sync: { ...rest, syncedAt: "1" } });
  clock.t += MIN;
  await otherDevicePuts(w, p.keys, "новее с другого телефона", clock.now());
  await p.sync.check();
  assert.equal((await p.store.current()).text, "мои записи");
  assert.deepEqual(await kept(p.store, "conflict"), ["новее с другого телефона"]);
});

test("partial wipe: a newer head is taken, and the last synced text and newest local version are kept", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await wiped(w, clock, "мои записи");
  await p.store.addVersion("version", "локальная правка, не загруженная");
  clock.t += MIN;
  await otherDevicePuts(w, p.keys, "новее с другого телефона", clock.now());
  await p.sync.check();
  assert.equal((await p.store.current()).text, "новее с другого телефона");
  assert.deepEqual(await kept(p.store, "recovery"), ["локальная правка, не загруженная", "мои записи"]);
  assert.deepEqual(await kept(p.store, "conflict"), []);
});

test("partial wipe: an older (replayed) head is not taken; the last synced text is, and the head is kept", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p0 = await phone(w, clock, { text: "старое" });
  await p0.sync.upload();
  const old = w.head(p0.keys.id);
  clock.t += MIN;
  const p = await wiped(w, clock, "мои записи");
  w.replayAsHead(p.keys.id, old);
  await p.sync.check();
  assert.equal((await p.store.current()).text, "мои записи");
  assert.deepEqual(await kept(p.store, "conflict"), ["старое"]);
});

test("a backup never starts with a blank note", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock);
  await p.store.save("x");
  await p.store.save(" ");
  await p.sync.upload({ force: true });
  await p.sync.check();
  assert.equal(w.puts().length, 0);
});

// ---------- setup and restore ----------

test("setup with a password that already has a copy restores it, and uploads nothing", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const old = await phone(w, clock, { text: "записи с прошлого телефона" });
  await old.sync.upload();
  const puts = w.puts().length;
  const { store, idb } = await loadedStore(freshIdb(), clock);
  const r = await connect({ password: PW, store, baseUrl: BASE, fetch: w.fetch, device: "new", create: true, iterations: 1000 });
  assert.equal(r.result, "restored");
  assert.equal(r.text, "записи с прошлого телефона");
  const p = await phone(w, clock, { idb, sync: await store.getMeta("sync") });
  await p.sync.check();
  await p.sync.flush();
  assert.equal(w.puts().length, puts);
  assert.equal((await p.store.current()).text, "записи с прошлого телефона");
});

test("setup offline over an existing copy: the first check restores it, never uploads blank", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const old = await phone(w, clock, { text: "записи с прошлого телефона" });
  await old.sync.upload();
  const puts = w.puts().length;
  const { store, idb } = await loadedStore(freshIdb(), clock);
  w.state.offline = true;
  const r = await connect({ password: PW, store, baseUrl: BASE, fetch: w.fetch, device: "new", create: true, iterations: 1000 });
  assert.deepEqual([r.result, r.offline], ["created", true]);
  w.state.offline = false;
  const p = await phone(w, clock, { idb, sync: await store.getMeta("sync") });
  await p.sync.flush();
  await p.sync.check();
  assert.equal((await p.store.current()).text, "записи с прошлого телефона");
  assert.equal(w.puts().length, puts);
});

test("setup offline, then typing: the copy's text is kept and pinned before hers goes on top", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const old = await phone(w, clock, { text: "длинные записи с прошлого телефона" });
  await old.sync.upload();
  const { store, idb } = await loadedStore(freshIdb(), clock);
  w.state.offline = true;
  await connect({ password: PW, store, baseUrl: BASE, fetch: w.fetch, device: "new", create: true, iterations: 1000 });
  w.state.offline = false;
  const p = await phone(w, clock, { idb, sync: await store.getMeta("sync") });
  await p.store.save("новое");
  await p.sync.check();
  assert.equal((await p.store.current()).text, "новое");
  assert.equal((await p.store.listVersions()).find((v) => v.kind === "conflict").text, "длинные записи с прошлого телефона");
  const [pin, mine] = w.puts().slice(-2);
  assert.equal(pin.headers["quick-keep"], "1");
  assert.equal(await decryptPut(p.keys, pin), "длинные записи с прошлого телефона");
  assert.equal(await decryptPut(p.keys, mine), "новое");
});

test("restore: a 404 writes nothing and never creates; only setup (with its confirm field) starts fresh", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const { store, idb } = await loadedStore(freshIdb(), clock);
  const before = await dump(idb);
  const r = await connect({ password: "never used password!!", store, baseUrl: BASE, fetch: w.fetch, device: "d", iterations: 1000 });
  assert.equal(r.result, "missing");
  assert.equal(await dump(idb), before);
  assert.equal(await store.getMeta("key"), undefined);
  assert.equal(w.puts().length, 0);
  const s = await connect({ password: "never used password!!", store, baseUrl: BASE, fetch: w.fetch, device: "d", create: true, iterations: 1000 });
  assert.equal(s.result, "created");
  assert.ok(await store.getMeta("key"));
  assert.equal(w.puts().length, 0);
});

test("restore offline throws and writes nothing; an unreadable copy is not adopted", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const { store, idb } = await loadedStore(freshIdb(), clock);
  const before = await dump(idb);
  w.state.offline = true;
  await assert.rejects(connect({ password: PW, store, baseUrl: BASE, fetch: w.fetch, device: "d", iterations: 1000 }));
  w.state.offline = false;
  const p = await phone(w, clock, { text: "x" });
  await p.sync.upload();
  w.bytes(p.keys.id, w.head(p.keys.id))[40] ^= 1;
  const r = await connect({ password: PW, store, baseUrl: BASE, fetch: w.fetch, device: "d", create: true, iterations: 1000 });
  assert.equal(r.result, "unreadable");
  assert.equal(await dump(idb), before);
});

test("setup whose lookup fails (server error or offline) never uploads until a lookup completes, then restores", async () => {
  for (const fail of ["503", "offline"]) {
    const clock = new Clock(), w = mockWorker(clock);
    const old = await phone(w, clock, { text: "длинные записи с прошлого телефона" });
    await old.sync.upload();
    const puts = w.puts().length;
    const { store, idb } = await loadedStore(freshIdb(), clock);
    const breakIt = (on) => { if (fail === "503") w.state.getStatus = on ? 503 : 0; else w.state.offline = on; };
    breakIt(true);
    const r = await connect({ password: PW, store, baseUrl: BASE, fetch: w.fetch, device: "new", create: true, iterations: 1000 });
    assert.equal(r.result, "created", fail);
    assert.equal((await store.getMeta("sync")).lookupPending, true);
    const p = await phone(w, clock, { idb, sync: await store.getMeta("sync") });
    p.sync.check();
    await typeAndSave(p, "новое");                 // she keeps typing; it is saved locally
    await p.sync.flush();
    await p.sync.upload({ force: true });
    await clock.advance(10 * MIN);                 // lookups retried with back-off, still failing
    assert.equal((await p.store.current()).text, "новое");
    assert.equal(w.puts().length, puts, `${fail}: no PUT before a lookup completed`);
    assert.ok(w.log.filter((q) => q.url.endsWith("/list")).length >= 3, "the lookup is retried");
    breakIt(false);
    await clock.advance(MAX_BACKOFF);
    assert.equal((await p.store.getMeta("sync")).lookupPending, false);
    assert.equal((await p.store.current()).text, "новое");
    assert.deepEqual(await kept(p.store, "conflict"), ["длинные записи с прошлого телефона"]);
    const [pin, mine] = w.puts().slice(puts);
    assert.equal(await decryptPut(p.keys, pin), "длинные записи с прошлого телефона");
    assert.equal(pin.headers["quick-keep"], "1");
    assert.equal(await decryptPut(p.keys, mine), "новое");
  }
});

test("setup whose lookup failed starts the copy only after a later lookup finds nothing", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const { store, idb } = await loadedStore(freshIdb(), clock);
  w.state.getStatus = 500;
  await connect({ password: "fresh new password here!", store, baseUrl: BASE, fetch: w.fetch, device: "d", create: true, iterations: 1000 });
  const p = await phone(w, clock, { idb, password: "fresh new password here!", sync: await store.getMeta("sync") });
  await typeAndSave(p, "первая заметка");
  await clock.advance(MAX_WAIT);
  assert.equal(w.puts().length, 0);
  w.state.getStatus = 0;
  await p.sync.check();
  assert.equal(w.puts().length, 1);
  assert.equal(await decryptPut(p.keys, w.puts()[0]), "первая заметка");
  assert.equal((await p.store.getMeta("sync")).lookupPending, false);
});

test("restore takes the greatest sealed savedAt, not a replayed old head; the head stays in the copy", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "версия 1" });
  await p.sync.upload();
  const oldKey = w.head(p.keys.id);
  clock.t += MIN;
  await p.store.save("версия 1 и 2");
  await p.sync.upload();
  clock.t += MIN;
  const replayed = w.replayAsHead(p.keys.id, oldKey);
  const found = await findBackup({ keys: await testKeys(PW), baseUrl: BASE, fetch: w.fetch });
  assert.equal(found.text, "версия 1 и 2");
  assert.equal(found.isHead, false);
  const { store } = await loadedStore(freshIdb(), clock);
  const r = await connect({ password: PW, store, baseUrl: BASE, fetch: w.fetch, device: "new", iterations: 1000 });
  assert.deepEqual([r.result, r.text], ["restored", "версия 1 и 2"]);
  assert.ok((await listBackup({ id: p.keys.id, baseUrl: BASE, fetch: w.fetch })).versions.some((v) => v.key === replayed));
  // The first check keeps the replayed text as a version and puts hers back on top.
  const n = await phone(w, clock, { idb: store.idb, sync: await store.getMeta("sync") });
  await n.sync.check();
  assert.equal((await n.store.current()).text, "версия 1 и 2");
  assert.deepEqual(await kept(n.store, "conflict"), ["версия 1"]);
  assert.equal(await decryptPut(p.keys, { body: w.bytes(p.keys.id, w.head(p.keys.id)) }), "версия 1 и 2");
});

test("restore with no head but versions (or only pins): restored from the versions", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "версия 1" });
  await p.sync.upload();
  clock.t += MIN;
  await p.store.save("версия 2");
  await p.sync.upload();
  w.dropHead(p.keys.id);
  const r = await findBackup({ keys: p.keys, baseUrl: BASE, fetch: w.fetch });
  assert.deepEqual([r.found, r.text], [true, "версия 2"]);
  // A chain that has only a pin: found, both by restore and by setup.
  const k = await testKeys("only a pin in this chain!!");
  await putText({ keys: k, base: `${BASE}/v1/n/${k.id}`, fetch: w.fetch, text: "закреплённый текст", savedAt: clock.now(), keep: true });
  assert.equal((await findBackup({ keys: k, baseUrl: BASE, fetch: w.fetch })).text, "закреплённый текст");
  const { store } = await loadedStore(freshIdb(), clock);
  const s = await connect({ password: "only a pin in this chain!!", store, baseUrl: BASE, fetch: w.fetch, device: "d", create: true, iterations: 1000 });
  assert.deepEqual([s.result, s.text], ["restored", "закреплённый текст"]);
});

test("Quick-Fallback: a served version that is not the head is never a parent or lastServerKey", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const k = await testKeys(PW);
  const pin = await putText({ keys: k, base: `${BASE}/v1/n/${k.id}`, fetch: w.fetch, text: "закреплённый текст", savedAt: clock.now(), keep: true });
  const res = await w.fetch(`${BASE}/v1/n/${k.id}`);
  assert.equal(res.headers.get("Quick-Fallback"), "1");
  assert.equal(res.headers.get("Quick-Key"), pin.key);
  // A phone with its own text (its setup lookup found nothing then) checks: it uploads with no parent.
  clock.t += MIN;
  const p = await phone(w, clock, { text: "моя заметка" });
  await p.sync.check();
  const put = w.puts().at(-1);
  assert.equal(put.headers["quick-parent"], undefined);
  assert.equal(await decryptPut(p.keys, put), "моя заметка");
  const sync = await p.store.getMeta("sync");
  assert.notEqual(sync.lastServerKey, pin.key);
  assert.equal(sync.lastServerKey, w.head(k.id));
  // history.html restoring into the copy also never names it as the parent.
  w.dropHead(k.id);
  clock.t += MIN;
  await restoreToCopy({ keys: k, baseUrl: BASE, fetch: w.fetch, now: clock.now(), text: "из истории" });
  assert.equal(w.puts().at(-1).headers["quick-parent"], undefined);
});

// ---------- ordering comes from inside the ciphertext ----------

test("rollback refusal: an old version re-served under a newer key is not fast-forwarded", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "версия 1" });
  await p.sync.upload();
  const oldKey = w.head(p.keys.id);
  clock.t += MIN;
  await p.store.save("версия 1 и 2");
  await p.sync.upload();
  clock.t += MIN;
  const replayed = w.replayAsHead(p.keys.id, oldKey); // newest key, old savedAt inside
  assert.ok(keyTime(replayed) > keyTime((await p.store.getMeta("sync")).lastServerKey));
  await p.sync.check();
  assert.equal((await p.store.current()).text, "версия 1 и 2");
  assert.deepEqual(p.remote, []);
  assert.equal((await p.store.listVersions()).find((v) => v.kind === "conflict").text, "версия 1");
  assert.equal(await decryptPut(p.keys, { body: w.bytes(p.keys.id, w.head(p.keys.id)) }), "версия 1 и 2");
});

test("savedAt sealed in each upload only grows, even if the clock goes back", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "раз" });
  await p.sync.upload();
  clock.t -= 60 * MIN;
  await p.store.save("раз два");
  await p.sync.upload();
  const [a, b] = await Promise.all(w.puts().map((r) => open(p.keys.encKey, p.keys.id, r.body)));
  assert.ok(b.savedAt > a.savedAt);
  assert.equal((await p.store.getMeta("sync")).syncedAt, b.savedAt);
});

test("isNewer: strictly newer than the last sync; never synced takes anything; unknown is never newer", () => {
  assert.equal(isNewer(5, { lastServerKey: "k", syncedAt: 4 }), true);
  assert.equal(isNewer(4, { lastServerKey: "k", syncedAt: 4 }), false);
  assert.equal(isNewer(5, { lastServerKey: "k" }), false);
  assert.equal(isNewer(undefined, { lastServerKey: null }), false);
  assert.equal(isNewer(1, { lastServerKey: null }), true);
});

// ---------- pins and conflicts ----------

test("pin contract: the pin carries no parent and never becomes the head; the real upload keeps its parent", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "длинный список дел" });
  await p.sync.upload();
  const parent = w.head(p.keys.id);
  await p.store.save("");
  await p.sync.upload();
  const [, pin, cleared] = w.puts();
  assert.equal(pin.headers["quick-keep"], "1");
  assert.equal(pin.headers["quick-parent"], undefined);
  assert.equal(cleared.headers["quick-parent"], parent);
  assert.ok(!w.head(p.keys.id).endsWith("-k"));
  assert.equal(await decryptPut(p.keys, { body: w.bytes(p.keys.id, w.head(p.keys.id)) }), "");
  assert.deepEqual(p.notices.filter((n) => n === "conflict"), []); // no false conflict from the pin
  assert.ok(w.versions(p.keys.id).some((k) => k.endsWith("-k")));
});

test("a conflict reported by a PUT is never dropped: kept later if its text cannot be fetched now", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const a = await phone(w, clock, { text: "А" });
  await a.sync.upload();
  const b = await phone(w, clock);
  await b.store.save("Б от другого телефона");
  await b.sync.upload({ force: true, parent: w.head(a.keys.id) });
  await a.store.save("А2");
  const real = w.fetch;
  a.sync.fetch = async (url, init) => {
    if (url.includes("/v/")) throw new TypeError("Failed to fetch"); // the connection drops after the PUT
    return real(url, init);
  };
  await a.sync.upload();
  const pending = (await a.store.getMeta("sync")).pendingConflicts;
  assert.equal(pending.length, 1);
  assert.equal((await a.store.listVersions()).find((v) => v.kind === "conflict"), undefined);
  a.sync.fetch = real;
  await a.sync.check();
  assert.equal((await a.store.listVersions()).find((v) => v.kind === "conflict").text, "Б от другого телефона");
  assert.deepEqual((await a.store.getMeta("sync")).pendingConflicts, []);
  assert.ok(a.notices.includes("conflict"));
});

test("two conflicts in a row whose texts cannot be read: both stay queued, survive a relaunch, are kept and pinned", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const a = await phone(w, clock, { text: "А" });
  await a.sync.upload();
  const b = await phone(w, clock);
  const real = w.fetch;
  const offlineReads = async (url, init) => {
    if (url.includes("/v/")) throw new TypeError("Failed to fetch");
    return real(url, init);
  };
  a.sync.fetch = offlineReads;
  // First conflict: the other phone wrote a long text; ours cuts it down.
  await b.store.save("первый длинный текст с другого телефона");
  await b.sync.upload({ force: true, parent: w.head(a.keys.id) });
  clock.t += MIN;
  await a.store.save("А2");
  await a.sync.upload();
  // Second conflict, before the first text could be read.
  await b.store.save("второй длинный текст с другого телефона, ещё длиннее");
  await b.sync.upload({ force: true, parent: w.head(a.keys.id) });
  clock.t += MIN;
  await a.store.save("А3");
  await a.sync.upload();
  const queued = (await a.store.getMeta("sync")).pendingConflicts;
  assert.equal(queued.length, 2);
  assert.deepEqual(queued.map((c) => c.uploaded), [{ length: 2, blank: false }, { length: 2, blank: false }]);
  assert.equal((await a.store.listVersions()).filter((v) => v.kind === "conflict").length, 0);
  // Relaunch: a new Sync over the same storage, online again.
  const pinsBefore = w.puts().filter((r) => r.headers["quick-keep"] === "1").length;
  const again = new Sync({ store: a.store, keys: a.keys, baseUrl: BASE, fetch: real, clock, onNotice: () => {} });
  await again.check();
  const kept = (await a.store.listVersions()).filter((v) => v.kind === "conflict").map((v) => v.text).sort();
  assert.deepEqual(kept, ["второй длинный текст с другого телефона, ещё длиннее", "первый длинный текст с другого телефона"]);
  const pins = await Promise.all(w.puts().filter((r) => r.headers["quick-keep"] === "1").slice(pinsBefore).map((r) => decryptPut(a.keys, r)));
  assert.deepEqual(pins.sort(), kept);
  assert.deepEqual((await a.store.getMeta("sync")).pendingConflicts, []);
});

test("a conflict queued by an older build (pendingConflict) is still kept", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const b = await phone(w, clock, { text: "текст другого телефона" });
  await b.sync.upload();
  const key = w.head(b.keys.id);
  const a = await phone(w, clock, { text: "моё", sync: { lastServerKey: key, syncedText: "моё", syncedAt: 1, dirty: false, pendingConflict: key } });
  await a.sync.check();
  assert.equal((await a.store.listVersions()).find((v) => v.kind === "conflict")?.text, "текст другого телефона");
  const sync = await a.store.getMeta("sync");
  assert.equal(sync.pendingConflict, null);
  assert.deepEqual(sync.pendingConflicts, []);
});

test("a race where ours empties the other phone's text pins the other text too", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const a = await phone(w, clock, { text: "общее" });
  await a.sync.upload();
  const b = await phone(w, clock);
  await b.store.save("длинный текст с другого телефона");
  await b.sync.upload({ force: true, parent: w.head(a.keys.id) });
  await a.store.save(" ");
  await a.sync.upload();
  const pins = await Promise.all(w.puts().filter((r) => r.headers["quick-keep"] === "1").map((r) => decryptPut(a.keys, r)));
  assert.ok(pins.includes("длинный текст с другого телефона"), pins.join(" | "));
});

test("history restore without a phone note: pins the head before a big cut and reports conflicts", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "длинная заметка, которая сейчас в копии" });
  await p.sync.upload();
  const r = await restoreToCopy({ keys: p.keys, baseUrl: BASE, fetch: w.fetch, now: clock.now(), text: "коротко" });
  assert.equal(r.conflict, false);
  const [pin, put] = w.puts().slice(-2);
  assert.equal(pin.headers["quick-keep"], "1");
  assert.equal(await decryptPut(p.keys, pin), "длинная заметка, которая сейчас в копии");
  assert.equal(await decryptPut(p.keys, put), "коротко");
  const list = await listBackup({ id: p.keys.id, baseUrl: BASE, fetch: w.fetch });
  assert.equal(list.head, w.head(p.keys.id));
  assert.equal(list.versions.filter((v) => v.keep).length, 1);
  // Someone else moved the head between the read and the write.
  const real = w.fetch;
  const racing = async (url, init) => {
    const res = await real(url, init);
    if ((init.method ?? "GET") === "GET") { clock.t += 1; await p.store.save("с телефона"); await p.sync.upload({ force: true }); }
    return res;
  };
  const r2 = await restoreToCopy({ keys: p.keys, baseUrl: BASE, fetch: racing, now: clock.now(), text: "из истории" });
  assert.equal(r2.conflict, true);
});

// ---------- refused for good: 413 / 400 ----------

test("413 stops retries at once and shows a notice; a changed text is tried again", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "текст" });
  w.state.putStatus = 413;
  await p.sync.upload();
  assert.equal(w.puts().length, 1);
  assert.ok(p.notices.includes("too-big"));
  assert.ok(!p.notices.includes("failed"));
  await clock.advance(60 * MIN);
  await p.sync.flush();
  assert.equal(w.puts().length, 1);
  w.state.putStatus = 0;
  await typeAndSave(p, "текст короче");
  await clock.advance(DEBOUNCE);
  assert.equal(w.puts().length, 2);
  assert.equal((await p.store.getMeta("sync")).dirty, false);
});

test("400 is permanent too; a note that would pad past 8 MiB is not even sent", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "текст" });
  w.state.putStatus = 400;
  await p.sync.upload();
  assert.ok(p.notices.includes("refused"));
  assert.equal(clock.pending(), 0);
  w.state.putStatus = 0;
  const huge = "a".repeat(4 * 1024 * 1024 + 1); // JSON over 4 MiB pads to 8 MiB + header
  await p.store.save(huge);
  const puts = w.puts().length;
  await p.sync.upload();
  assert.equal(w.puts().length, puts);
  assert.equal(p.notices.at(-1), "too-big");
  assert.equal(clock.pending(), 0);
  assert.equal((await p.store.current()).text, huge); // the phone keeps it all
});

// ---------- round 3 ----------

// Pins go through; every normal PUT gets a 503.
const normalPutsFail = (w) => async (url, init = {}) =>
  (init.method === "PUT" && !init.headers?.["Quick-Keep"] ? new Response("busy", { status: 503 }) : w.fetch(url, init));

test("a pin is sealed with the savedAt of the text it holds: restore never ranks it above a newer head", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "длинный текст, который потом вырежут" });
  await p.sync.upload();
  const { syncedAt } = await p.store.getMeta("sync");
  clock.t += 30_000;
  await otherDevicePuts(w, p.keys, "новее с другого телефона", clock.now()); // a committed, newer head
  clock.t += 30_000;
  await p.store.save("");
  p.sync.fetch = normalPutsFail(w);               // the pin lands, the cut itself does not
  await p.sync.upload();
  const pin = w.puts().find((r) => r.headers["quick-keep"] === "1");
  assert.equal((await open(p.keys.encKey, p.keys.id, pin.body)).savedAt, syncedAt);
  const found = await findBackup({ keys: p.keys, baseUrl: BASE, fetch: w.fetch });
  assert.deepEqual([found.text, found.isHead], ["новее с другого телефона", true]);
});

test("restore ranking: on a tie the head wins over a pin of the same text", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "длинный текст, который потом вырежут" });
  await p.sync.upload();
  const head = w.head(p.keys.id);
  clock.t += MIN;
  await p.store.save("");
  p.sync.fetch = normalPutsFail(w);
  await p.sync.upload();
  assert.ok(w.versions(p.keys.id).some((k) => k.endsWith("-k")));
  const found = await findBackup({ keys: p.keys, baseUrl: BASE, fetch: w.fetch });
  assert.deepEqual([found.key, found.isHead], [head, true]);
});

test("pins made for a conflict or from history keep their own savedAt; unknown stays unknown", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "длинная заметка в копии" });
  await p.sync.upload();
  const { syncedAt } = await p.store.getMeta("sync");
  clock.t += MIN;
  await restoreToCopy({ keys: p.keys, baseUrl: BASE, fetch: w.fetch, now: clock.now(), text: "коротко" });
  const pin = w.puts().find((r) => r.headers["quick-keep"] === "1");
  assert.equal((await open(p.keys.encKey, p.keys.id, pin.body)).savedAt, syncedAt);
  // A conflict whose text has no sealed savedAt is pinned without one.
  clock.t += MIN;
  await otherDevicePuts(w, p.keys, "длинный текст без даты с другого телефона", undefined);
  await p.store.save("x");
  await p.sync.upload();
  const pins = w.puts().filter((r) => r.headers["quick-keep"] === "1");
  const last = await open(p.keys.encKey, p.keys.id, pins.at(-1).body);
  assert.equal(last.text, "длинный текст без даты с другого телефона");
  assert.equal(last.savedAt, null);
});

test("restoring a pins-only chain never makes the pin lastServerKey or the next Quick-Parent", async () => {
  const pwd = "only a pin in this chain!!";
  for (const how of ["restore", "late lookup"]) {
    const clock = new Clock(), w = mockWorker(clock);
    const k = await testKeys(pwd);
    const pin = await putText({ keys: k, base: `${BASE}/v1/n/${k.id}`, fetch: w.fetch, text: "закреплённый текст", savedAt: clock.now(), keep: true });
    const { store, idb } = await loadedStore(freshIdb(), clock);
    if (how === "late lookup") w.state.offline = true;
    await connect({ password: pwd, store, baseUrl: BASE, fetch: w.fetch, device: "d", create: how !== "restore", iterations: 1000 });
    w.state.offline = false;
    const p = await phone(w, clock, { idb, password: pwd, sync: await store.getMeta("sync") });
    await p.sync.check();
    assert.equal((await p.store.current()).text, "закреплённый текст", how);
    assert.equal((await p.store.getMeta("sync")).lastServerKey, null, how);
    clock.t += MIN;
    await typeAndSave(p, "закреплённый текст и дальше");
    await p.sync.upload();
    const put = w.puts().at(-1);
    assert.equal(await decryptPut(p.keys, put), "закреплённый текст и дальше");
    assert.equal(put.headers["quick-parent"], undefined, `${how}: no parent named after ${pin.key}`);
    assert.equal((await p.store.getMeta("sync")).lastServerKey, w.head(k.id));
  }
});

test("isNewer: a known syncedAt decides even without lastServerKey", () => {
  assert.equal(isNewer(5, { lastServerKey: null, syncedAt: 6 }), false);
  assert.equal(isNewer(7, { lastServerKey: null, syncedAt: 6 }), true);
});

test("setup's late lookup finds versions it cannot read: still a copy, nothing is uploaded over it", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const old = await phone(w, clock, { text: "записи с прошлого телефона" });
  await old.sync.upload();
  w.bytes(old.keys.id, w.head(old.keys.id))[40] ^= 1;    // the only version cannot be read
  const puts = w.puts().length;
  const { store, idb } = await loadedStore(freshIdb(), clock);
  w.state.offline = true;
  await connect({ password: PW, store, baseUrl: BASE, fetch: w.fetch, device: "new", create: true, iterations: 1000 });
  w.state.offline = false;
  const p = await phone(w, clock, { idb, sync: await store.getMeta("sync") });
  await typeAndSave(p, "набрано без связи");
  await p.sync.check();
  await p.sync.flush();
  await clock.advance(10 * MIN);
  assert.equal(w.puts().length, puts, "no PUT over a copy that exists");
  assert.equal((await p.store.getMeta("sync")).lookupPending, true);
  assert.ok(p.notices.includes("unreadable"));
  assert.ok(w.log.filter((q) => q.url.endsWith("/list")).length >= 3, "the lookup is tried again");
  assert.equal((await p.store.current()).text, "набрано без связи");
});

test("an unknown syncedAt stays unknown through an unchanged-head check, so a later wipe takes no replayed head", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p0 = await phone(w, clock, { text: "старое" });
  await p0.sync.upload();
  const old = w.head(p0.keys.id);
  clock.t += MIN;
  const idb = freshIdb();
  const first = await phone(w, clock, { text: "мои записи", idb });
  await first.sync.upload();
  const { syncedAt, ...rest } = await first.store.getMeta("sync");
  assert.equal(typeof syncedAt, "number");
  const p = await phone(w, clock, { idb, sync: { ...rest, syncedAt: null } }); // synced without a known savedAt
  await p.sync.check();                                                       // the head is unchanged
  assert.equal((await p.store.getMeta("sync")).syncedAt, null, "unknown is not 0");
  await deleteCurrent(idb);
  clock.t += MIN;
  w.replayAsHead(p.keys.id, old);
  const again = await phone(w, clock, { idb, sync: await p.store.getMeta("sync") });
  await again.sync.check();
  assert.equal((await again.store.current()).text, "мои записи");
  assert.deepEqual(await kept(again.store, "conflict"), ["старое"]);
});

test("a conflict whose text could not be fetched is tried again soon, without waiting for a check", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const a = await phone(w, clock, { text: "А" });
  await a.sync.upload();
  const b = await phone(w, clock);
  await b.store.save("Б от другого телефона");
  await b.sync.upload({ force: true, parent: w.head(a.keys.id) });
  await a.store.save("А2");
  let failing = 3;
  a.sync.fetch = async (url, init = {}) => {
    if (url.includes("/v/") && failing-- > 0) return new Response("", { status: 503 }); // a server hiccup
    return w.fetch(url, init);
  };
  await a.sync.upload();
  assert.equal((await a.store.getMeta("sync")).pendingConflicts.length, 1);
  await clock.advance(60_000);                     // no check, no typing: only the retry timer
  assert.deepEqual(await kept(a.store, "conflict"), ["Б от другого телефона"]);
  assert.deepEqual((await a.store.getMeta("sync")).pendingConflicts, []);
  assert.equal(clock.pending(), 0, "no retry left once kept");
});

test("the conflict queue holds each key once, and a key is never fetched and pinned twice at once", async () => {
  const q = pendingConflicts({ pendingConflict: "a", pendingConflicts: [{ key: "b", uploaded: null }, { key: "a", uploaded: { length: 1, blank: false } }, { key: "b", uploaded: null }] });
  assert.deepEqual(q.map((c) => c.key), ["b", "a"]);
  assert.deepEqual(q[1].uploaded, { length: 1, blank: false }, "the entry that knows the upload wins over the legacy key");
  const clock = new Clock(), w = mockWorker(clock);
  const b = await phone(w, clock, { text: "длинный текст другого телефона" });
  await b.sync.upload();
  const key = w.head(b.keys.id);
  const a = await phone(w, clock, { text: "x", sync: { lastServerKey: key, syncedText: "x", syncedAt: 1, dirty: false,
    pendingConflicts: [{ key, uploaded: { length: 1, blank: false } }, { key, uploaded: { length: 1, blank: false } }] } });
  const pins = () => w.puts().filter((r) => r.headers["quick-keep"] === "1").length;
  await Promise.all([a.sync.check(), a.sync.check()]);
  assert.equal(pins(), 1);
  assert.deepEqual(await kept(a.store, "conflict"), ["длинный текст другого телефона"]);
  assert.deepEqual((await a.store.getMeta("sync")).pendingConflicts, []);
});

// ---------- round 4: pins, pins-only restores, undated restores ----------

test("a pin of the synced text is sealed with that text's own savedAt, never one borrowed from another text", async () => {
  for (const sharedAt of ["dated", "undated"]) {
    const clock = new Clock(), w = mockWorker(clock);
    const p = await phone(w, clock, { text: "старый текст этого телефона" });
    await p.sync.upload();                                      // syncedAt = T0, of this text
    clock.t += MIN;
    // Another phone, its clock 10 minutes behind, writes five versions; the
    // last is the very text she has typed here too.
    const behind = () => clock.now() - 10 * MIN;
    const shared = "общий длинный текст, набранный на обоих телефонах";
    for (const d of ["черновик 1", "черновик 2", "черновик 3", "черновик 4"]) await otherDevicePuts(w, p.keys, d, behind());
    const at = sharedAt === "dated" ? behind() : undefined;
    await otherDevicePuts(w, p.keys, shared, at);
    await p.store.save(shared);
    await p.sync.check();                                       // same text: synced, without uploading
    assert.equal((await p.store.getMeta("sync")).syncedText, shared, sharedAt);
    clock.t += MIN;
    await otherDevicePuts(w, p.keys, "новее с другого телефона", behind() + 5 * MIN);
    await p.store.save("");
    p.sync.fetch = normalPutsFail(w);                           // the pin lands, the cut does not
    await p.sync.upload();
    const pin = w.puts().find((r) => r.headers["quick-keep"] === "1");
    const sealed = await open(p.keys.encKey, p.keys.id, pin.body);
    assert.equal(sealed.text, shared);
    assert.equal(sealed.savedAt, at ?? null, `${sharedAt}: the pin's own text's savedAt`);
    const found = await findBackup({ keys: p.keys, baseUrl: BASE, fetch: w.fetch });
    assert.deepEqual([found.text, found.isHead], ["новее с другого телефона", true], sharedAt);
  }
});

test("after a pins-only restore, clearing the note is uploaded (pin first, no parent) and a fresh restore stays blank", async () => {
  const pwd = "a pin she later clears!!!";
  const clock = new Clock(), w = mockWorker(clock);
  const k = await testKeys(pwd);
  const text = "закреплённый текст, который она потом сотрёт";
  await putText({ keys: k, base: `${BASE}/v1/n/${k.id}`, fetch: w.fetch, text, savedAt: clock.now(), keep: true });
  const { store, idb } = await loadedStore(freshIdb(), clock);
  await connect({ password: pwd, store, baseUrl: BASE, fetch: w.fetch, device: "d", iterations: 1000 });
  const p = await phone(w, clock, { idb, password: pwd, sync: await store.getMeta("sync") });
  await p.sync.check();
  assert.equal((await p.store.current()).text, text);
  const before = w.puts().length;
  clock.t += MIN;
  await typeAndSave(p, "");
  await clock.advance(DEBOUNCE);
  const puts = w.puts().slice(before);
  assert.equal(puts.length, 2, "the pin, then the clear");
  assert.equal(puts[0].headers["quick-keep"], "1");
  assert.equal(await decryptPut(p.keys, puts[0]), text);
  assert.equal(await decryptPut(p.keys, puts[1]), "");
  assert.equal(puts[1].headers["quick-parent"], undefined, "no head: no parent");
  assert.equal((await p.store.getMeta("sync")).dirty, false);
  const found = await findBackup({ keys: k, baseUrl: BASE, fetch: w.fetch });
  assert.deepEqual([found.text, found.isHead], ["", true]);
  const fresh = await loadedStore(freshIdb(), clock);
  await connect({ password: pwd, store: fresh.store, baseUrl: BASE, fetch: w.fetch, device: "e", iterations: 1000 });
  assert.equal((await fresh.store.current())?.text ?? "", "", "the cleared text does not come back");
});

test("a blank note that never took a pins-only copy is not uploaded over it", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const k = await testKeys(PW);
  await putText({ keys: k, base: `${BASE}/v1/n/${k.id}`, fetch: w.fetch, text: "текст в копии", savedAt: clock.now(), keep: true });
  const p = await phone(w, clock, { text: "x" });
  await p.store.save("");
  await p.store.setMeta("sync", { lastServerKey: null, syncedText: "текст в копии", syncedAt: clock.now(), dirty: false });
  const before = w.puts().length;
  await p.sync.check();
  await p.sync.flush();
  assert.equal(w.puts().length, before);
});

test("restored from an undated pin: a later head never replaces her text, it is kept as a conflict", async () => {
  assert.equal(isNewer(1, { lastServerKey: null, syncedText: "из закреплённой копии", syncedAt: null }), false);
  assert.equal(isNewer(1, { lastServerKey: null, syncedText: "", syncedAt: null }), true);
  for (const other of ["", "другой текст с другого телефона"]) {
    const pwd = "an undated pin, then a head!";
    const clock = new Clock(), w = mockWorker(clock);
    const k = await testKeys(pwd);
    const text = "закреплённый текст без даты";
    await putText({ keys: k, base: `${BASE}/v1/n/${k.id}`, fetch: w.fetch, text, savedAt: undefined, keep: true });
    const { store, idb } = await loadedStore(freshIdb(), clock);
    await connect({ password: pwd, store, baseUrl: BASE, fetch: w.fetch, device: "d", iterations: 1000 });
    const p = await phone(w, clock, { idb, password: pwd, sync: await store.getMeta("sync") });
    await p.sync.check();
    assert.equal((await p.store.current()).text, text);
    assert.equal((await p.store.getMeta("sync")).syncedAt, null);
    clock.t += MIN;
    await putText({ keys: k, base: `${BASE}/v1/n/${k.id}`, fetch: w.fetch, text: other, savedAt: clock.now() });
    await p.sync.check();
    assert.equal((await p.store.current()).text, text, JSON.stringify(other));
    assert.deepEqual(p.remote, [], "the note was never replaced");
    assert.deepEqual(await kept(p.store, "remote"), []);
    if (other) assert.deepEqual(await kept(p.store, "conflict"), [other]);
    assert.ok(p.notices.includes("conflict"));
  }
});
