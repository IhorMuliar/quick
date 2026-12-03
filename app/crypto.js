// Keys and envelopes. Only the output of seal() ever leaves the phone.
// Design: docs/storage-design.md §2 and §3 (Envelope).

export const SALT = "quick.ihormuliar.github.io/v1";
export const ITERATIONS = 1_000_000;
export const MIN_PASSWORD = 20;
export const MIN_DISTINCT = 10;
export const MIN_BITS = 70;
const VERSION = 1;
const IV_BYTES = 12;
const MIN_PADDED = 16 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
const subtle = () => globalThis.crypto.subtle;
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const hkdf = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) });

// Why a new password is too weak, or null. The salt is a constant and the id
// is public, so the password alone protects the backup (storage-design §2).
// Returns "short", "word" (a common word or keyboard name is in it),
// "pattern" (long repeats, runs like "abcd"/"4321", keyboard rows) or "weak".
// The common-word and pattern checks apply to every password, also to one
// in iOS's format (three groups of six letters and digits), since she can
// type that shape herself ("qwerty-qwerty-Qwert1"). iOS's own random
// suggestion is ~71 bits and passes them (crypto.test.js generates them);
// its random syllables may repeat letters, so for that shape only an
// imitation like "aaaaaa-aaaaaa-Aaaaa1" counts as too few characters.
// Any other password needs 20+ characters, 10+ different ones and a rough
// estimate of 70+ bits: each character counts log2(size of its alphabet),
// except steps like "ab" or "21".
export function passwordProblem(password) {
  const chars = [...password];
  if (chars.length < MIN_PASSWORD) return "short";
  const apple = isAppleSuggested(password);
  if (apple ? new Set(chars).size < 6 || /(.)\1{3}/i.test(password) : new Set(chars).size < MIN_DISTINCT) return "weak";
  if (hasCommonWord(password)) return "word";
  if (hasPattern(password)) return "pattern";
  if (apple) return null;
  const pools = [[/[a-z]/, 26], [/[A-Z]/, 26], [/[0-9]/, 10], [/[ -~]/, 33]];
  let pool = 0;
  for (const [re, size] of pools) if (chars.some((c) => re.test(c))) pool += size;
  if (chars.some((c) => !/[ -~]/.test(c))) pool += 66; // Cyrillic and the rest
  let counted = 0;
  for (let i = 0; i < chars.length; i++) {
    const step = i ? chars[i].codePointAt(0) - chars[i - 1].codePointAt(0) : 99;
    if (Math.abs(step) > 1) counted++;
  }
  return counted * Math.log2(pool) >= MIN_BITS ? null : "weak";
}

// "xumgo3-tekxeb-Mizpyb": three groups of six, one capital, one digit.
export function isAppleSuggested(password) {
  return /^[a-zA-Z0-9]{6}-[a-zA-Z0-9]{6}-[a-zA-Z0-9]{6}$/.test(password)
    && password.replace(/[^A-Z]/g, "").length === 1 && password.replace(/[^0-9]/g, "").length === 1;
}

// Tried first by anyone guessing: kept short on purpose. Latin-layout
// spellings of Russian words ("gfhjkm" = «пароль») are included.
const COMMON = [
  "password", "passwort", "parol", "пароль", "парол", "gfhjkm", "qwerty", "qwertz", "azerty", "йцукен", "фывап",
  "asdf", "zxcv", "1q2w3e", "1qaz", "1234", "4321", "0000", "1111", "1212", "6969", "admin", "login", "letmein",
  "welcome", "iloveyou", "love", "monkey", "dragon", "sunshine", "princess", "master", "secret", "football",
  "iphone", "apple", "quick", "привет", "ghbdtn", "любовь", "секрет", "логин", "админ",
];
// Leet spellings count too: "p@ssw0rd" is "password".
const LEET = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s", "!": "i" };

function hasCommonWord(password) {
  const lower = password.toLowerCase();
  const letters = [...lower].map((c) => LEET[c] ?? c).filter((c) => /\p{L}/u.test(c)).join("");
  return COMMON.some((w) => lower.includes(w) || letters.includes(w));
}

const ROWS = ["1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm", "йцукенгшщзхъ", "фывапролджэ", "ячсмитьбю"];

function hasPattern(password) {
  const s = password.toLowerCase();
  // The same character 4 times, a short chunk 3 times, 4+ characters twice in
  // a row, or a third of the password (6+ characters) twice anywhere.
  if (/(.)\1{3}/u.test(s) || /(.{2,6})\1{2}/u.test(s) || /(.{4,})\1/u.test(s)) return true;
  const third = Math.max(6, Math.ceil([...s].length / 3));
  if (new RegExp(`(.{${third},}).*\\1`, "u").test(s)) return true;
  // 4 characters in a row going up or down by one: "abcd", "4321", "абвг".
  const cp = [...s].map((c) => c.codePointAt(0));
  for (let i = 3; i < cp.length; i++) {
    const d = cp[i] - cp[i - 1];
    if (Math.abs(d) === 1 && cp[i - 1] - cp[i - 2] === d && cp[i - 2] - cp[i - 3] === d) return true;
  }
  // 5 neighbouring keys of one keyboard row, either way.
  for (const row of ROWS) {
    for (const r of [row, [...row].reverse().join("")]) {
      for (let i = 0; i + 5 <= r.length; i++) if (s.includes(r.slice(i, i + 5))) return true;
    }
  }
  return false;
}

// password -> { encKey (non-extractable AES-GCM key), id (32 hex), writeToken (64 hex) }.
// The password itself is not kept anywhere.
export async function deriveKeys(password, iterations = ITERATIONS) {
  const pw = await subtle().importKey("raw", enc.encode(password.normalize("NFC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await subtle().deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: enc.encode(SALT), iterations }, pw, 256);
  const master = await subtle().importKey("raw", bits, "HKDF", false, ["deriveKey", "deriveBits"]);
  const encKey = await subtle().deriveKey(hkdf("quick/v1/enc"), master,
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const id = hex(await subtle().deriveBits(hkdf("quick/v1/id"), master, 128));
  const writeToken = hex(await subtle().deriveBits(hkdf("quick/v1/write"), master, 256));
  return { encKey, id, writeToken };
}

// Pad JSON bytes with spaces to max(16 KiB, next power of two), so the server
// learns only a size bucket.
export function pad(bytes) {
  let size = MIN_PADDED;
  while (size < bytes.length) size *= 2;
  const out = new Uint8Array(size).fill(0x20);
  out.set(bytes);
  return out;
}

// { text, savedAt, device } -> 0x01 ‖ IV(12) ‖ AES-GCM ciphertext, AAD = id.
// `iv` is only passed by the test vector.
export async function seal(encKey, id, payload, iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))) {
  const plain = pad(enc.encode(JSON.stringify(payload)));
  const ct = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(id) }, encKey, plain);
  const out = new Uint8Array(1 + IV_BYTES + ct.byteLength);
  out[0] = VERSION;
  out.set(iv, 1);
  out.set(new Uint8Array(ct), 1 + IV_BYTES);
  return out;
}

// Envelope -> payload. Throws on a wrong key, wrong id, or any changed byte.
export async function open(encKey, id, envelope) {
  const bytes = new Uint8Array(envelope);
  if (bytes.length < 1 + IV_BYTES + 16 || bytes[0] !== VERSION) throw new Error("bad envelope");
  const plain = await subtle().decrypt(
    { name: "AES-GCM", iv: bytes.subarray(1, 1 + IV_BYTES), additionalData: enc.encode(id) },
    encKey, bytes.subarray(1 + IV_BYTES));
  const payload = JSON.parse(dec.decode(plain));
  if (typeof payload?.text !== "string") throw new Error("bad payload");
  return payload;
}
