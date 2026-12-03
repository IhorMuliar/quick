// The main screen: one sheet, two arrows, and the one-time password forms.
// Storage rules live in store.js, backup in sync.js; this file only wires them up.

import { BACKUP_URL, TOP_ARROW } from "./config.js";
import { Store, SaveQueue, acquireEditorLock, releaseEditorLock } from "./store.js";
import { Sync, connect, behindDays, launchMode } from "./sync.js";
import { passwordProblem, isAppleSuggested } from "./crypto.js";

const $ = (id) => document.getElementById(id);
const frame = $("frame"), sheet = $("sheet"), grow = $("grow"), text = $("text");
const quiet = $("quiet"), quietAction = $("quiet-action");
const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) };
const blank = (t) => !t || t.trim() === "";
const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

const store = new Store({ idb: indexedDB });
let editable = false;
let sync = null;
let shown = null; // the text last put on screen by the app (not typed)
const notes = { saveFailed: false, locked: false, paused: false, unreadable: false, refused: "", conflict: false, behind: 0 };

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
  shown = value;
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

// Saves are serialized; only the newest text waits its turn (store.js SaveQueue).
let saveRetry = 0;
const saves = new SaveQueue(store, {
  onSaved: () => {
    if (notes.saveFailed) { notes.saveFailed = false; renderQuiet(); }
    sync?.changed();
  },
  onFailed: () => {
    // The text stays on screen; the next input, flush or this timer tries again.
    notes.saveFailed = true;
    renderQuiet();
    clearTimeout(saveRetry);
    saveRetry = setTimeout(() => { if (notes.saveFailed) requestSave(); }, 5_000);
  },
});
function requestSave() {
  if (!editable) return Promise.resolve();
  return saves.request(text.value);
}

// Saves what she typed and waits for IndexedDB to commit it. Only typing is
// saved: a recovered note that is merely shown is written back by the launch
// check, from the newest copy there is. False if the text on screen is not
// stored (the grey line then says so).
async function saveTyping() {
  localStorage.setItem("quick.scroll", String(Math.round(sheet.scrollTop)));
  if (!editable) return true;
  const ok = await saves.settle(() => text.value, shown).catch(() => false);
  if (!ok && !notes.saveFailed) { notes.saveFailed = true; renderQuiet(); }
  return ok;
}

async function flush() {
  await saveTyping();
  if (editable) await sync?.flush();
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) flush();
  else sync?.check().then(updateBehind);
});
addEventListener("pagehide", flush);
// Back from the versions page out of the back-forward cache: the lock was
// given away, so start again from storage.
addEventListener("pageshow", (e) => { if (e.persisted) location.reload(); });

// ---------- backup ----------

function startSync(key) {
  notes.paused = false;
  sync = new Sync({
    store, keys: key, baseUrl: BACKUP_URL, fetch: (...a) => fetch(...a), clock,
    onRemoteText: async (remote) => {
      if (text.value === shown && !saves.running) setText(remote);
      else { await store.addVersion("conflict", remote); notes.conflict = true; renderQuiet(); }
    },
    onNotice: (what) => {
      if (what === "conflict") notes.conflict = true;
      // Setup's late lookup found a copy it cannot read: nothing is uploaded over it.
      if (what === "unreadable") notes.unreadable = true;
      if (what === "looked-up") notes.unreadable = false;
      if (what === "too-big" || what === "refused") notes.refused = what;
      if (what === "ok") notes.refused = "";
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

// One grey line after the text; never part of the note. The conflict line
// opens the versions page, where the other text is.
function renderQuiet() {
  let line = "", action = "", toHistory = false;
  if (notes.saveFailed) line = "Не удалось сохранить заметку. Текст на экране, попробую ещё раз.";
  else if (notes.locked) line = "Quick уже открыт в другом окне. Здесь можно только читать.";
  else if (notes.paused) action = "Копия на паузе: нужен пароль. Ввести пароль";
  else if (notes.unreadable) line = "Копию в интернете найти удалось, а прочитать — нет. Ничего не изменено, на телефоне всё сохранено.";
  else if (notes.refused === "too-big") line = "Заметка слишком большая для копии в интернете. На телефоне всё сохранено.";
  else if (notes.refused) line = "Копия в интернете не принимает заметку. На телефоне всё сохранено.";
  else if (notes.conflict) { line = "Есть другая версия, она сохранена. Нажмите, чтобы посмотреть."; toHistory = true; }
  else if (notes.behind) line = `Копия не обновлялась ${notes.behind} ${days(notes.behind)}. На телефоне всё сохранено — нужен интернет.`;
  quiet.textContent = line;
  quiet.hidden = !line;
  quiet.dataset.history = toHistory ? "1" : "";
  if (toHistory) quiet.setAttribute("role", "link"); else quiet.removeAttribute("role");
  quietAction.textContent = action;
  quietAction.hidden = !action;
}
quietAction.addEventListener("click", () => { restoreFrom = "frame"; show("restore"); });
quiet.addEventListener("click", () => { if (quiet.dataset.history) openHistory(); });

// The versions page: from the conflict line, or by holding the top arrow.
// Never while the newest typing is only on screen: the editor is read-only
// while she leaves, and everything on screen must have committed, also what
// reached it during the upload; else she stays, the editor is writable
// again and the grey line says so.
let leaving = false;
async function openHistory() {
  if (leaving) return;
  leaving = true;
  text.readOnly = true;
  let go = false;
  try {
    if (!(await saveTyping())) return;
    if (editable) await sync?.flush().catch(() => {});
    go = await saveTyping(); // the screen again, after the upload
  } finally {
    leaving = false;
    if (!go) text.readOnly = !editable;
  }
  if (!go) return;
  releaseEditorLock();
  location.href = "history.html";
}

function days(n) {
  const a = n % 10, b = n % 100;
  if (a === 1 && b !== 11) return "день";
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return "дня";
  return "дней";
}

// ---------- arrows ----------

const HOLD = 1_000;
let holdTimer = 0, held = false;
const arrows = { "arrow-top": TOP_ARROW, "arrow-bottom": TOP_ARROW === "end" ? "start" : "end" };
for (const [id, where] of Object.entries(arrows)) {
  const b = $(id);
  b.setAttribute("aria-label", where === "end" ? "В конец" : "В начало");
  // Keep focus where it is: closed keyboard stays closed, open stays open.
  b.addEventListener("pointerdown", (e) => e.preventDefault());
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", () => { if (!held) go(where); held = false; });
}

// The hidden way to the versions page: hold the top arrow for a second.
// A normal tap still scrolls; nothing is drawn for it.
const topArrow = $("arrow-top");
topArrow.addEventListener("pointerdown", () => {
  held = false;
  clearTimeout(holdTimer);
  holdTimer = setTimeout(() => { held = true; openHistory(); }, HOLD);
});
for (const type of ["pointerup", "pointercancel", "pointerleave"]) {
  topArrow.addEventListener(type, () => clearTimeout(holdTimer));
}
topArrow.addEventListener("contextmenu", (e) => e.preventDefault());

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

const PICK = "Нажмите в поле «Пароль» и выберите пароль, который предлагает iPhone.";

$("setup").addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.currentTarget, pw = form.password.value;
  const problem = passwordProblem(pw);
  // In iOS's format but refused: typed in that shape, or (rarely) a suggestion
  // that happens to contain a word or a run. Another suggestion will do.
  if (problem && isAppleSuggested(pw)) return formError(form, `В пароле есть слово или ряд, которые подбирают первыми. Выберите в подсказке другой пароль, который предлагает iPhone.`);
  if (problem === "short") return formError(form, `Пароль слишком короткий: нужно не меньше 20 знаков. ${PICK}`);
  if (problem === "word") return formError(form, `В пароле есть слово, которое подбирают первым (например, «пароль», «qwerty», «1234»). ${PICK}`);
  if (problem === "pattern") return formError(form, `В пароле есть повтор или ряд подряд (например, «аааа», «abcd», «4321», «qwert»). ${PICK}`);
  if (problem) return formError(form, `Этот пароль слишком простой: его легко подобрать. ${PICK}`);
  if (pw !== form.confirm.value) return formError(form, "Пароли не совпадают. Введите один и тот же пароль два раза.");
  join(form, { password: pw, create: true });
});

$("restore").addEventListener("submit", (e) => {
  e.preventDefault();
  join(e.currentTarget, { password: e.currentTarget.password.value, create: false });
});

// Setup and restore share one path (sync.js connect()): the copy is looked up
// first, so setup with a password that already has a copy restores it; key,
// sync state and note are then saved in one transaction. Restore never
// creates: after "no copy" only «Начать заново» leads to setup.
async function join(form, { password, create }) {
  const button = form.querySelector(".btn"), label = button.textContent;
  formError(form, "");
  $("start-fresh").hidden = true;
  button.disabled = true;
  button.textContent = create ? label : "Возвращаю…";
  try {
    const r = await connect({ password, store, baseUrl: BACKUP_URL, fetch: (...a) => fetch(...a), device: randomHex(4), create });
    if (r.result === "unreadable") return formError(form, "Копию найти удалось, а прочитать — нет. Ничего не изменено.");
    if (r.result === "missing") {
      formError(form, "Пароль не подошёл. Выберите в подсказке пароль для «Quick» и попробуйте ещё раз.");
      $("start-fresh").hidden = false;
      return;
    }
    notes.conflict ||= r.conflict;
    showSheet(r.text, true);
    startSync(await store.getMeta("key"));
  } catch (e) {
    formError(form, e.offline ? "Нет связи с интернетом. Попробуйте ещё раз, когда он появится." : "Не получилось. Попробуйте ещё раз.");
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

let restoreFrom = "setup";
for (const b of document.querySelectorAll("[data-go]")) {
  b.addEventListener("click", () => {
    if (b.dataset.go === "restore") { if (restoreFrom !== "frame") restoreFrom = "setup"; show("restore"); }
    else show(restoreFrom);
  });
}
$("start-fresh").addEventListener("click", () => show("setup"));
