// Keys and envelopes. Only the output of seal() ever leaves the phone.
// Design: docs/storage-design.md §2 and §3 (Envelope).

export const SALT = "quick.ihormuliar.github.io/v1";
export const ITERATIONS = 1_000_000;
export const MIN_PASSWORD = 16;
const VERSION = 1;
const IV_BYTES = 12;
const MIN_PADDED = 16 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });
const subtle = () => globalThis.crypto.subtle;
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const hkdf = (info) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) });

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
