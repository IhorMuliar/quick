// Fills in the two links of check.html. Sends nothing anywhere, reads nothing
// from this phone, and never builds a link with her note's id in it: the copy
// itself is shown inside Quick, on the versions page, after unlocking.
import { SOURCE_URL, CHANGES_URL } from "./config.js";

document.getElementById("source").href = SOURCE_URL;
document.getElementById("changes").href = CHANGES_URL;
