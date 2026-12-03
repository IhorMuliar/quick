import { test } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync, hkdfSync, createCipheriv, createHash } from "node:crypto";
import { deriveKeys, seal, open, pad, passwordProblem, isAppleSuggested, SALT, ITERATIONS, MIN_PASSWORD } from "../crypto.js";
import { testKeys } from "./helpers.js";

const PW = "xumgo3-tekxeb-Mizpyb";
const PAYLOAD = { text: "Позвонить маме в субботу", savedAt: 0, device: "dev1" };

// Frozen: changing the salt, iteration count, HKDF labels or envelope layout
// would strand every existing backup, so these values must never change.
const VECTOR = {
  id: "9fdabcfc1a0502fc677abcd6c8301d59",
  writeToken: "4c73f1f497446a049443079f95f9c4bc2ff9f67b1ae127a458209dc8e63b373e",
  envelopeSha256: "d42c4b14e9708aa609f7de3c060f8fb2f800bc87e4aa785169e805da135867ac",
  envelopeLength: 16413,
};

test("test vector: constants are frozen", () => {
  assert.equal(SALT, "quick.ihormuliar.github.io/v1");
  assert.equal(ITERATIONS, 1_000_000);
});

test("test vector: WebCrypto keys and envelope match the frozen values and an independent node:crypto derivation", async () => {
  const keys = await deriveKeys(PW);
  assert.equal(keys.id, VECTOR.id);
  assert.equal(keys.writeToken, VECTOR.writeToken);
  assert.equal(keys.encKey.extractable, false);
  const iv = new Uint8Array(12).fill(7);
  const env = await seal(keys.encKey, keys.id, PAYLOAD, iv);
  assert.equal(env.length, VECTOR.envelopeLength);
  assert.equal(createHash("sha256").update(env).digest("hex"), VECTOR.envelopeSha256);

  // Same thing, computed without crypto.js.
  const master = pbkdf2Sync(PW, SALT, ITERATIONS, 32, "sha256");
  const h = (info, len) => Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), info, len));
  assert.equal(h("quick/v1/id", 16).toString("hex"), VECTOR.id);
  assert.equal(h("quick/v1/write", 32).toString("hex"), VECTOR.writeToken);
  const plain = Buffer.alloc(16384, 0x20);
  Buffer.from(JSON.stringify(PAYLOAD)).copy(plain);
  const c = createCipheriv("aes-256-gcm", h("quick/v1/enc", 32), Buffer.from(iv));
  c.setAAD(Buffer.from(VECTOR.id));
  const expected = Buffer.concat([Buffer.from([1]), iv, c.update(plain), c.final(), c.getAuthTag()]);
  assert.deepEqual(Buffer.from(env), expected);
});

test("round-trip of Russian text, emoji and line breaks", async () => {
  const k = await testKeys();
  const text = "Купить: молоко, гречку, яблоки\n\nПолить цветы в среду 🌱 — ёлка, «кавычки»\r\n";
  const env = await seal(k.encKey, k.id, { text, savedAt: 1, device: "a" });
  const back = await open(k.encKey, k.id, env);
  assert.deepEqual(back, { text, savedAt: 1, device: "a" });
});

test("envelope is 0x01 ‖ IV ‖ ciphertext and contains no plaintext", async () => {
  const k = await testKeys();
  const text = "Позвонить маме в субботу, спросить про рассаду";
  const env = await seal(k.encKey, k.id, { text, savedAt: 1, device: "a" });
  assert.equal(env[0], 1);
  const raw = Buffer.from(env);
  assert.equal(raw.includes(Buffer.from(text)), false);
  assert.equal(raw.includes(Buffer.from("маме")), false);
  assert.equal(raw.includes(Buffer.from('"text"')), false);
  // Fresh IV each time: the same text never gives the same bytes.
  const again = await seal(k.encKey, k.id, { text, savedAt: 1, device: "a" });
  assert.notDeepEqual(Buffer.from(again), raw);
});

test("tampering with any part fails", async () => {
  const k = await testKeys();
  const env = await seal(k.encKey, k.id, { text: "секрет", savedAt: 1, device: "a" });
  for (const i of [0, 5, 20, env.length - 1]) {
    const bad = env.slice();
    bad[i] ^= 1;
    await assert.rejects(open(k.encKey, k.id, bad));
  }
  await assert.rejects(open(k.encKey, k.id, env.slice(0, env.length - 1)));
  await assert.rejects(open(k.encKey, k.id, new Uint8Array(10)));
});

test("AAD binds the envelope to its id", async () => {
  const k = await testKeys();
  const env = await seal(k.encKey, k.id, { text: "секрет", savedAt: 1, device: "a" });
  await assert.rejects(open(k.encKey, "0".repeat(32), env));
});

test("a wrong password gives a different id and cannot decrypt", async () => {
  const right = await testKeys("right password, long enough");
  const wrong = await testKeys("wrong password, long enough");
  assert.notEqual(right.id, wrong.id);
  assert.notEqual(right.writeToken, wrong.writeToken);
  const env = await seal(right.encKey, right.id, { text: "секрет", savedAt: 1, device: "a" });
  await assert.rejects(open(wrong.encKey, right.id, env));
});

test("padding: max(16 KiB, next power of two), with spaces", () => {
  assert.equal(pad(new Uint8Array(0)).length, 16384);
  assert.equal(pad(new Uint8Array(16384)).length, 16384);
  assert.equal(pad(new Uint8Array(16385)).length, 32768);
  assert.equal(pad(new Uint8Array(100_000)).length, 131072);
  const p = pad(new TextEncoder().encode("{}"));
  assert.equal(p[2], 0x20);
  assert.equal(p[p.length - 1], 0x20);
});

test("envelope size reveals only the size bucket", async () => {
  const k = await testKeys();
  const short = await seal(k.encKey, k.id, { text: "a", savedAt: 1, device: "a" });
  const longer = await seal(k.encKey, k.id, { text: "б".repeat(5000), savedAt: 1, device: "a" });
  assert.equal(short.length, longer.length);
  assert.equal(short.length, 16384 + 29);
});

// ---------- password strength ----------

test("password strength: iOS's suggested passwords pass", () => {
  for (const pw of ["xumgo3-tekxeb-Mizpyb", "Bozkek-6qyrga-cewnuv", "hydPuq-mubma3-vejsyX", "fijhu8-Jovxag-pyrwaz"]) {
    assert.equal(passwordProblem(pw), null, pw);
  }
  assert.equal(passwordProblem("корова молоко трава поле"), null);
});

test("password strength: short, repeated or sequential passwords are refused", () => {
  assert.equal(MIN_PASSWORD, 20);
  assert.equal(passwordProblem("xumgo3-tekxeb"), "short");
  assert.equal(passwordProblem("MyPassword123456!"), "short"); // 17 characters
  for (const pw of ["aaaaaaaaaaaaaaaaaaaa", "аааааааааааааааааааа", "Aa1!Aa1!Aa1!Aa1!Aa1!", "aaaaaa-aaaaaa-Aaaaa1"]) {
    assert.equal(passwordProblem(pw), "weak", pw);
  }
});

test("password strength: typed passwords with common words are refused, in any case or leet", () => {
  for (const pw of ["MyPassword123456!xyz9", "Kx7 PASSWORD vt9 lmq#z", "p@ssw0rd-is-very-long-ok", "мой пароль от заметки, длинный",
    "Qwerty!Zmxn-Lake-Fern-9", "йцукен и ещё что-то такое", "Bright7-1234-Garden-Owl", "gfhjkm-ochen-dlinnyi-9"]) {
    assert.equal(passwordProblem(pw), "word", pw);
  }
});

test("password strength: repeats, runs and keyboard rows are refused", () => {
  for (const pw of ["Lantern-zzzz-Harbor-Fig", "river-xyxyxy-stone-Lamp9", "Wolf9-Moth8-Wolf9-Moth8", "Garden-abcd-Violet-Hm9",
    "Garden-9876-Violet-Hm#", "зелёный абвг дом у реки", "Garden-asdfg-Violet-H9", "Garden-poiuy-Violet-H9", "зелёный фывап дом и сад"]) {
    assert.ok(["pattern", "word"].includes(passwordProblem(pw)), pw);
  }
  assert.equal(passwordProblem("Garden-abcd-Violet-Hm9"), "pattern");
  assert.equal(passwordProblem("Garden-poiuy-Violet-H9"), "pattern");
});

test("password strength: a long passphrase of her own passes", () => {
  for (const pw of ["Lantern harbor violet 9 meadow", "Зимний лес молчит под снегом", "Xk9#mQ2vL7pR4tW8zN3bY6"]) {
    assert.equal(passwordProblem(pw), null, pw);
  }
});

// iOS: three groups of six syllable letters, one capital and one digit.
// Seeded, so every run checks the same passwords.
function applePasswords(seed) {
  let a = seed >>> 0;
  const rand = (n) => { // mulberry32
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
  const C = "bcdfghjkmnpqrstvwxz", V = "aeiouy", pick = (s) => s[rand(s.length)];
  return () => {
    const g = [0, 1, 2].map(() => [...(pick(C) + pick(V) + pick(C) + pick(C) + pick(V) + pick(C))]);
    g[rand(3)][rand(2) ? 5 : 0] = String(rand(10));
    for (;;) {
      const [x, y] = [rand(3), rand(6)];
      if (/[a-z]/.test(g[x][y])) { g[x][y] = g[x][y].toUpperCase(); break; }
    }
    return g.map((x) => x.join("")).join("-");
  };
}

test("password strength: random iOS suggested passwords pass the word and pattern checks too", () => {
  const next = applePasswords(20261203);
  for (let i = 0; i < 20; i++) {
    const pw = next();
    assert.equal(pw.length, 20);
    assert.ok(isAppleSuggested(pw), pw);
    assert.equal(passwordProblem(pw), null, pw);
  }
  // Over many, a few contain a word or a run by chance ("nadmin", "gocdef"):
  // refused, and she picks another suggestion. Keep that rare.
  let refused = 0;
  for (let i = 0; i < 20_000; i++) if (passwordProblem(next()) !== null) refused++;
  assert.ok(refused < 60, `${refused} of 20000 refused`);
  // Even an unlucky one with repeated syllables.
  assert.equal(passwordProblem("2iqWiq-qipwiq-xiqwiq"), null);
});

test("password strength: a typed password in iOS's format gets the word and pattern checks", () => {
  for (const pw of ["qwerty-qwerty-Qwert1", "Passwo-rdxumg-tevaz7", "admin1-Xumgok-tevazo", "zxcvbn-Xumgok-tevaz1"]) {
    assert.ok(isAppleSuggested(pw), pw);
    assert.ok(["word", "pattern"].includes(passwordProblem(pw)), pw);
  }
  assert.equal(passwordProblem("qwerty-qwerty-Qwert1"), "word");
  assert.equal(passwordProblem("bacdef-xumgok-Tevaz7"), "pattern"); // "cdef"
  assert.equal(passwordProblem("xumgok-xumgok-Xumgo7"), "pattern"); // a group twice
});
