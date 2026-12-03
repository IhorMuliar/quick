// The main screen: one sheet, two arrows, and the one-time password forms.
// Storage rules live in store.js, backup in sync.js; this file only wires them up.

import { BACKUP_URL, TOP_ARROW } from "./config.js";
import { Store, acquireEditorLock } from "./store.js";
import { Sync, findBackup, behindDays, launchMode } from "./sync.js";
import { deriveKeys, MIN_PASSWORD } from "./crypto.js";

const $ = (id) => document.getElementById(id);
const frame = $("frame"), sheet = $("sheet"), grow = $("grow"), text = $("text");
const quiet = $("quiet"), quietAction = $("quiet-action");
const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) };
const blank = (t) => !t || t.trim() === "";
const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

const store = new Store({ idb: indexedDB });
let editable = false;
let sync = null;
const notes = { saveFailed: false, locked: false, paused: false, conflict: false, behind: 0 };

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});

const standalone = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
if (standalone) start(); else showMessage("Добавьте на экран „Домой“");

// ---------- launch ----------

async function start() {
  const locked = await acquireEditorLock(navigator.locks);
  let loaded;
  try {
    loaded = await store.load();
  } catch {
    showMessage("Не удалось открыть заметку");
    return;
  }
  askPersist();
  const key = await store.getMeta("key");
  const mode = launchMode({ locked, key, ...loaded });
  if (mode === "setup") return show("setup");
  notes.locked = mode === "read-only";
  notes.paused = mode === "paused";
  showSheet(loaded.text, mode !== "read-only");
  if (mode === "sync") startSync(key);
}

function askPersist() {
  navigator.storage?.persisted?.().then((p) => p || navigator.storage.persist()).catch(() => {});
}

function show(id) {
  for (const s of ["frame", "setup", "restore", "message"]) $(s).hidden = s !== id;
}

function showMessage(line) {
  $("message-text").textContent = line;
  show("message");
}

// ---------- the sheet ----------

function setText(value) {
  text.value = value;
  grow.dataset.value = value;
}

function showSheet(value, canEdit) {
  setText(value);
  editable = canEdit;
  text.readOnly = !canEdit;
  show("frame");
  fitViewport();
  renderQuiet();
  const pos = Number(localStorage.getItem("quick.scroll"));
  if (value && pos > 0) sheet.scrollTop = pos;
  if (canEdit && blank(value)) text.focus();
}

text.addEventListener("input", () => {
  grow.dataset.value = text.value;
  sync?.typing();
  requestSave();
});

// Saves are serialized; only the newest text waits its turn.
let want = null, saving = null;
function requestSave() {
  if (!editable) return Promise.resolve();
  want = text.value;
  saving ??= runSaves().finally(() => { saving = null; });
  return saving;
}
async function runSaves() {
  while (want !== null) {
    const t = want;
    want = null;
    try {
      await store.save(t);
      if (notes.saveFailed) { notes.saveFailed = false; renderQuiet(); }
      sync?.changed();
    } catch {
      notes.saveFailed = true; // the text stays on screen; next input or flush tries again
      renderQuiet();
      return;
    }
  }
}

async function flush() {
  localStorage.setItem("quick.scroll", String(Math.round(sheet.scrollTop)));
  if (!editable) return;
  if (text.value !== store.baseline || notes.saveFailed) await requestSave();
  else await saving;
  await sync?.flush();
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) flush();
  else sync?.check().then(updateBehind);
});
addEventListener("pagehide", flush);

// ---------- backup ----------

function startSync(key) {
  notes.paused = false;
  sync = new Sync({
    store, keys: key, baseUrl: BACKUP_URL, fetch: (...a) => fetch(...a), clock,
    onRemoteText: async (remote, local) => {
      if (text.value === local && !saving) setText(remote);
      else { await store.addVersion("conflict", remote); notes.conflict = true; renderQuiet(); }
    },
    onNotice: (what) => {
      if (what === "conflict") notes.conflict = true;
      updateBehind();
    },
  });
  sync.check().then(updateBehind);
}

async function updateBehind() {
  const s = await store.getMeta("sync").catch(() => null);
  notes.behind = behindDays(s, (await store.current().catch(() => null))?.text ?? "", Date.now());
  renderQuiet();
}

// One grey line after the text; never part of the note.
function renderQuiet() {
  let line = "", action = "";
  if (notes.saveFailed) line = "Не удалось сохранить заметку. Текст на экране, попробую ещё раз.";
  else if (notes.locked) line = "Quick уже открыт в другом окне. Здесь можно только читать.";
  else if (notes.paused) action = "Копия на паузе: нужен пароль. Ввести пароль";
  else if (notes.conflict) line = "Есть другая версия, она сохранена.";
  else if (notes.behind) line = `Копия не обновлялась ${notes.behind} ${days(notes.behind)}. На телефоне всё сохранено — нужен интернет.`;
  quiet.textContent = line;
  quiet.hidden = !line;
  quietAction.textContent = action;
  quietAction.hidden = !action;
}
quietAction.addEventListener("click", () => { restoreFrom = "frame"; show("restore"); });

function days(n) {
  const a = n % 10, b = n % 100;
  if (a === 1 && b !== 11) return "день";
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return "дня";
  return "дней";
}

// ---------- arrows ----------

const arrows = { "arrow-top": TOP_ARROW, "arrow-bottom": TOP_ARROW === "end" ? "start" : "end" };
for (const [id, where] of Object.entries(arrows)) {
  const b = $(id);
  b.setAttribute("aria-label", where === "end" ? "В конец" : "В начало");
  // Keep focus where it is: closed keyboard stays closed, open stays open.
  b.addEventListener("pointerdown", (e) => e.preventDefault());
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", () => go(where));
}

function go(where) {
  if (document.activeElement === text) {
    const pos = where === "end" ? text.value.length : 0;
    text.setSelectionRange(pos, pos);
  }
  scrollSheet(where === "end" ? sheet.scrollHeight - sheet.clientHeight : 0);
}

// About 300 ms; from further than 3 screens, jump and smooth only the last screen.
let anim = 0;
function scrollSheet(target) {
  cancelAnimationFrame(anim);
  const screen = sheet.clientHeight;
  if (Math.abs(target - sheet.scrollTop) > 3 * screen) {
    sheet.scrollTop = target + (target > sheet.scrollTop ? -screen : screen);
  }
  const from = sheet.scrollTop, t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / 300);
    sheet.scrollTop = from + (target - from) * (1 - Math.pow(1 - k, 3));
    if (k < 1) anim = requestAnimationFrame(step);
  };
  anim = requestAnimationFrame(step);
}
sheet.addEventListener("touchstart", () => cancelAnimationFrame(anim), { passive: true });

// Tapping below the last line puts the caret at the end.
$("below").addEventListener("click", () => {
  if (!editable) return;
  text.focus();
  text.setSelectionRange(text.value.length, text.value.length);
});

// ---------- keyboard: the frame follows the visible area ----------

function fitViewport() {
  const vv = window.visualViewport;
  const h = vv ? vv.height : innerHeight;
  document.documentElement.style.setProperty("--vh", `${h}px`);
  frame.classList.toggle("kb-up", document.activeElement === text && h < innerHeight * 0.85);
  if (scrollY || scrollX) scrollTo(0, 0);
}
window.visualViewport?.addEventListener("resize", fitViewport);
window.visualViewport?.addEventListener("scroll", fitViewport);
addEventListener("resize", fitViewport);
text.addEventListener("focus", () => setTimeout(fitViewport, 50));
text.addEventListener("blur", () => setTimeout(fitViewport, 50));

// ---------- setup and restore ----------

function formError(form, line) {
  const p = form.querySelector(".err");
  p.textContent = line;
  p.hidden = !line;
}

$("setup").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget, button = form.querySelector(".btn");
  const pw = form.password.value;
  if (pw.length < MIN_PASSWORD) {
    return formError(form, "Пароль слишком короткий. Нажмите в поле «Пароль» и выберите пароль, который предлагает iPhone.");
  }
  if (pw !== form.confirm.value) return formError(form, "Пароли не совпадают. Введите один и тот же пароль два раза.");
  formError(form, "");
  button.disabled = true;
  try {
    const keys = await deriveKeys(pw);
    const local = (await store.current())?.text ?? "";
    await store.setMeta("key", { ...keys, device: randomHex(4) });
    await store.setMeta("sync", { lastServerKey: null, syncedText: "", dirty: !blank(local), lastOkAt: Date.now() });
    showSheet(text.value || local, true);
    startSync(await store.getMeta("key"));
  } catch {
    formError(form, "Не получилось. Попробуйте ещё раз.");
  } finally {
    button.disabled = false;
  }
});

let restoreFrom = "setup";
for (const b of document.querySelectorAll("[data-go]")) {
  b.addEventListener("click", () => {
    if (b.dataset.go === "restore") { restoreFrom = "setup"; show("restore"); }
    else show(restoreFrom);
  });
}

$("restore").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget, button = form.querySelector(".btn");
  formError(form, "");
  button.disabled = true;
  button.textContent = "Возвращаю…";
  try {
    let found;
    try {
      found = await findBackup({ password: form.password.value, baseUrl: BACKUP_URL, fetch: (...a) => fetch(...a) });
    } catch {
      return formError(form, "Нет связи с интернетом. Попробуйте ещё раз, когда он появится.");
    }
    if (!found.found) return formError(form, "Пароль не подошёл. Выберите в подсказке пароль для «Quick» и попробуйте ещё раз.");
    if (found.unreadable) return formError(form, "Копию найти удалось, а прочитать — нет. Ничего не изменено.");
    const local = (await store.current())?.text ?? "";
    const hadSync = await store.getMeta("sync");
    await store.setMeta("key", { ...found.keys, device: randomHex(4) });
    if (blank(local) && blank(text.value)) {
      await store.setMeta("sync", { lastServerKey: null, syncedText: "", dirty: false, lastOkAt: Date.now() });
      await store.adoptRemote(found.text, local, found.key);
      showSheet(found.text, true);
    } else {
      // Her phone still has text: keep it; the backup check keeps the other as a version.
      if (!hadSync) await store.setMeta("sync", { lastServerKey: null, syncedText: "", dirty: true, lastOkAt: Date.now() });
      showSheet(text.value, true);
    }
    startSync(await store.getMeta("key"));
  } catch {
    formError(form, "Не получилось. Попробуйте ещё раз.");
  } finally {
    button.disabled = false;
    button.textContent = "Вернуть записи";
  }
});
