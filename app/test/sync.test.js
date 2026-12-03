import { test } from "node:test";
import assert from "node:assert/strict";
import { Sync, findBackup, behindDays, launchMode, keyTime, DEBOUNCE, MAX_WAIT, MAX_BACKOFF, NOTICE_AFTER } from "../sync.js";
import { open, seal } from "../crypto.js";
import { Store } from "../store.js";
import { loadedStore, freshIdb, mockWorker, testKeys, Clock, BASE, MIN, settle } from "./helpers.js";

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
  const r = await findBackup({ password: "never used password!!", baseUrl: BASE, fetch: w.fetch, iterations: 1000 });
  assert.equal(r.found, false);
  assert.equal(w.puts().length, 0);
});

test("restore: finds and decrypts the newest version", async () => {
  const clock = new Clock(), w = mockWorker(clock);
  const p = await phone(w, clock, { text: "мои записи" });
  await p.sync.upload();
  const r = await findBackup({ password: PW, baseUrl: BASE, fetch: w.fetch, iterations: 1000 });
  assert.equal(r.found, true);
  assert.equal(r.text, "мои записи");
  assert.equal(r.keys.id, p.keys.id);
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
  const r = await findBackup({ password: PW, baseUrl: BASE, fetch: w.fetch, iterations: 1000 });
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
  // She re-enters the password.
  const r = await findBackup({ password: PW, baseUrl: BASE, fetch: w.fetch, iterations: 1000 });
  await store.setMeta("key", { ...r.keys, device: "dev1" });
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
  await findBackup({ password: PW, baseUrl: BASE, fetch: w.fetch, iterations: 1000 });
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
