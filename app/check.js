// Fills in the three links of check.html. Sends nothing anywhere.
// The copy's address needs the note id: from the link (check.html#<id>) or,
// when opened inside the app, from this phone's storage.
import { BACKUP_URL, SOURCE_URL, CHANGES_URL } from "./config.js";
import { Store } from "./store.js";

document.getElementById("source").href = SOURCE_URL;
document.getElementById("changes").href = CHANGES_URL;

async function noteId() {
  const fromLink = /^#([0-9a-f]{32})$/.exec(location.hash)?.[1];
  if (fromLink) return fromLink;
  try {
    const store = new Store({ idb: indexedDB });
    await store.load();
    return (await store.getMeta("key"))?.id;
  } catch {
    return undefined;
  }
}

noteId().then((id) => {
  if (!id) return;
  const look = document.getElementById("look");
  look.href = `${BACKUP_URL}/v1/n/${id}/look`;
  look.hidden = false;
  document.getElementById("look-dash").hidden = false;
});
