// history.html: every kept version, read-only, and «Вернуть эту версию».
// Restoring only adds: the current text is kept as a version first (on the
// phone), or stays in the copy as an older version (in the copy).
// Not linked from the main screen.

import { BACKUP_URL } from "./config.js";
import { Store, acquireEditorLock } from "./store.js";
import { listBackup, putText } from "./sync.js";
import { open, deriveKeys } from "./crypto.js";

const $ = (id) => document.getElementById(id);
const store = new Store({ idb: indexedDB });
const fetchFn = (...a) => fetch(...a);
let keys = null;       // from this phone, or from the password typed here
let canRestoreHere = false;

const KIND = {
  current: "Сейчас в заметке",
  version: "Версия",
  daily: "Начало дня",
  before: "Перед удалением текста",
  outside: "Изменения из другого окна",
  remote: "До загрузки из копии",
  conflict: "Другая версия из копии",
  copy: "Из копии",
  keep: "Из копии, перед удалением текста",
};

function when(ms) {
  const d = new Date(ms);
  const opts = { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return d.toLocaleString("ru-RU", opts);
}
const firstLine = (t) => (t.split("\n").find((l) => l.trim()) ?? "(пусто)").slice(0, 80);

function row({ at, kind, line }, onOpen) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "row";
  const title = document.createElement("b");
  title.textContent = when(at);
  const sub = document.createElement("span");
  sub.textContent = line ? `${KIND[kind]} · ${line}` : KIND[kind];
  b.append(title, sub);
  b.addEventListener("click", onOpen);
  return b;
}

// ---------- this phone ----------

async function showLocal() {
  let loaded;
  try {
    loaded = await store.load();
  } catch {
    $("status-copy").textContent = "Не удалось открыть записи на этом телефоне.";
    return false;
  }
  const cur = await store.current();
  const versions = await store.listVersions();
  keys = (await store.getMeta("key")) ?? null;
  const sync = await store.getMeta("sync");
  if (keys) {
    $("status-copy").textContent = sync?.lastServerKey
      ? `Копия обновлялась ${when(sync.lastOkAt)}.` : "Копии в интернете ещё нет.";
    $("look").href = `${BACKUP_URL}/v1/n/${keys.id}/look`;
    $("status-look").hidden = false;
    const persisted = await navigator.storage?.persisted?.().catch(() => undefined);
    if (persisted !== undefined) {
      $("status-persist").textContent = persisted
        ? "Записи на телефоне защищены от автоматической очистки."
        : "iPhone пока не защитил записи от автоматической очистки.";
      $("status-persist").hidden = false;
    }
  } else {
    $("status-copy").textContent = "На этом телефоне Quick не настроен.";
  }
  if (!cur && !versions.length && !keys) return false;
  canRestoreHere = await acquireEditorLock(navigator.locks);
  const list = $("local-list");
  list.replaceChildren();
  if (cur) list.append(row({ at: cur.savedAt, kind: "current", line: firstLine(cur.text) },
    () => preview({ at: cur.savedAt, kind: "current", text: cur.text })));
  for (const v of versions) {
    list.append(row({ at: v.at, kind: v.kind, line: firstLine(v.text) }, () => preview(v)));
  }
  $("local").hidden = false;
  return loaded;
}

// ---------- the copy ----------

async function showRemote() {
  const note = $("remote-note");
  if (!keys) { $("unlock").hidden = false; return; }
  let versions;
  try {
    versions = await listBackup({ id: keys.id, baseUrl: BACKUP_URL, fetch: fetchFn });
  } catch {
    note.textContent = "Копию сейчас не открыть: нет связи с интернетом.";
    note.hidden = false;
    return;
  }
  if (!versions.length) { note.textContent = "В копии пока ничего нет."; note.hidden = false; return; }
  const list = $("remote-list");
  list.replaceChildren(...versions.map((v) => {
    const kind = v.key.endsWith("-k") ? "keep" : "copy";
    return row({ at: v.at, kind }, () => previewRemote(v, kind));
  }));
  list.hidden = false;
}

async function previewRemote(v, kind) {
  try {
    const res = await fetchFn(`${BACKUP_URL}/v1/n/${keys.id}/v/${v.key}`, { method: "GET" });
    if (!res.ok) throw new Error();
    const { text } = await open(keys.encKey, keys.id, await res.arrayBuffer());
    preview({ at: v.at, kind, text });
  } catch {
    $("remote-note").textContent = "Эту версию сейчас не открыть.";
    $("remote-note").hidden = false;
  }
}

$("unlock").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget, err = form.querySelector(".err"), btn = form.querySelector(".btn");
  btn.disabled = true;
  err.hidden = true;
  try {
    const k = await deriveKeys(form.password.value);
    keys = { ...k, device: "history" };
    const versions = await listBackup({ id: keys.id, baseUrl: BACKUP_URL, fetch: fetchFn });
    if (!versions.length) {
      keys = null;
      err.textContent = "Пароль не подошёл. Выберите в подсказке пароль для «Quick» и попробуйте ещё раз.";
      err.hidden = false;
      return;
    }
    form.hidden = true;
    await showRemote();
  } catch {
    keys = null;
    err.textContent = "Нет связи с интернетом. Попробуйте ещё раз, когда он появится.";
    err.hidden = false;
  } finally {
    btn.disabled = false;
  }
});

// ---------- preview and restore ----------

let shown = null;
function preview(v) {
  shown = v;
  $("preview-title").textContent = when(v.at);
  $("preview-kind").textContent = KIND[v.kind];
  $("preview-text").value = v.text;
  $("preview-err").hidden = true;
  $("preview-done").hidden = true;
  $("restore").hidden = v.kind === "current";
  $("restore").disabled = false;
  $("lists").hidden = true;
  $("preview").hidden = false;
  scrollTo(0, 0);
}

$("preview-back").addEventListener("click", () => {
  $("preview").hidden = true;
  $("lists").hidden = false;
});

$("restore").addEventListener("click", async () => {
  const btn = $("restore"), err = $("preview-err"), ok = $("preview-done");
  btn.disabled = true;
  err.hidden = true;
  try {
    if (localReady) {
      if (!canRestoreHere) throw new Error("locked");
      await store.restoreVersion(shown.text);
      ok.textContent = "Готово: эта версия снова в заметке. То, что было в заметке, сохранено как версия.";
    } else {
      // Only the copy is here (e.g. opened in Safari): add it to the copy as
      // the newest version. The phone takes it at its next launch and keeps
      // its own text as a version.
      const head = (await listBackup({ id: keys.id, baseUrl: BACKUP_URL, fetch: fetchFn }))[0]?.key;
      await putText({ keys, base: `${BACKUP_URL}/v1/n/${keys.id}`, fetch: fetchFn, now: Date.now(),
        text: shown.text, parentKey: head });
      ok.textContent = "Готово: эта версия теперь последняя в копии, прежняя тоже осталась. Quick на телефоне возьмёт её, когда его откроют.";
    }
    ok.hidden = false;
    btn.hidden = true;
  } catch (e) {
    err.textContent = e.message === "locked"
      ? "Quick открыт в другом окне. Закройте его и попробуйте ещё раз."
      : "Не получилось. Ничего не изменено, попробуйте ещё раз.";
    err.hidden = false;
    btn.disabled = false;
  }
});

let localReady = false;
showLocal().then((r) => { localReady = Boolean(r); return showRemote(); });
