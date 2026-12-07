// Notespice - a self-hosted, database-less markdown notes app.
// Copyright (C) 2026 the Notespice authors.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License version 3, as
// published by the Free Software Foundation. It is distributed WITHOUT
// ANY WARRANTY; see the LICENSE file, or <https://www.gnu.org/licenses/>.

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
    });
  });
}

let currentTitle = null;
let originalTitle = null;
let mode = "wysiwyg";
let saveTimer = null;
let savePending = false;
let saidSavedFor = null;
let saveInFlight = null;
let saveTries = 0;
let leaveWarned = false;
let noteGen = 0;
let editGen = 0;
let bodyDirty = false;
let loadedContent = "";
let allNotes = [];

const el = (id) => document.getElementById(id);

document.execCommand("defaultParagraphSeparator", false, "p");
document.execCommand("styleWithCSS", false, false);

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (res.status === 401) {
    showLogin();
    throw new Error("not logged in");
  }
  return res;
}

async function apiJson(path, options = {}) {
  const res = await api(path, options);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    const failure = new Error(body.error || "request failed");
    failure.status = res.status;
    throw failure;
  }
  return res.json();
}

if (window.visualViewport) {
  const visible = window.visualViewport;
  const fitToVisible = () => {
    if (visible.scale > 1.01) {
      document.documentElement.style.removeProperty("--visible-height");
      return;
    }
    document.documentElement.style.setProperty("--visible-height", visible.height + "px");
    if (window.scrollY) window.scrollTo(0, 0);
  };
  visible.addEventListener("resize", fitToVisible);
  visible.addEventListener("scroll", fitToVisible);
  fitToVisible();
}

let sessionInfo = { setup_needed: false, has_passkeys: false };

function showScreen(id) {
  for (const name of ["login-screen", "app-screen", "signin-settings-screen", "locked-export-screen"]) {
    el(name).hidden = name !== id;
  }
  if (id !== "locked-export-screen") {
    el("locked-export-password").value = "";
    el("locked-export-repeat").value = "";
    sayError("locked-export-error", "");
  }
}

function showLogin() {
  showScreen("login-screen");
  showLoginStep(sessionInfo.setup_needed ? "setup-form" : "login-form");
}

function showApp() {
  showScreen("app-screen");
}

async function enterApp() {
  showApp();
  try {
    await loadNotes();
  } catch (err) {
    console.error("Failed to load notes after login:", err);
    showFailure("Logged in, but the notes would not load: " + err.message);
  }
}

const LOGIN_STEPS = ["passkey-step", "login-form", "code-form", "setup-form", "setup-code-form", "recovery-step"];

function showLoginStep(id) {
  const passkeys = id === "login-form" && sessionInfo.has_passkeys && passkeysWork();
  for (const step of LOGIN_STEPS) el(step).hidden = step !== id && !(step === "passkey-step" && passkeys);
  const first = el(id).querySelector("input, button");
  if (first) first.focus();
}

function sayError(id, message) {
  el(id).textContent = message || "";
  el(id).hidden = !message;
}

async function post(path, body) {
  let res;
  try {
    res = await fetch(`/api${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  } catch (err) {
    throw new Error("Could not reach the server");
  }
  const reply = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(reply.error || "Something went wrong");
  return reply;
}

function onSubmit(formId, errorId, work) {
  el(formId).addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = el(formId).querySelector("button[type=submit]");
    sayError(errorId, "");
    button.disabled = true;
    try {
      await work();
    } catch (err) {
      sayError(errorId, err.message);
    } finally {
      button.disabled = false;
    }
  });
}

onSubmit("login-form", "login-error", async () => {
  await post("/login", { username: el("login-username").value, password: el("login-password").value });
  el("login-password").value = "";
  showLoginStep("code-form");
});

onSubmit("code-form", "code-error", async () => {
  await post("/login/code", { code: el("login-code").value });
  el("login-code").value = "";
  await enterApp();
});

onSubmit("setup-form", "setup-error", async () => {
  const reply = await post("/setup/begin", {
    proof: el("setup-proof").value,
    username: el("setup-username").value,
    password: el("setup-password").value,
    origin: location.origin,
  });
  el("setup-password").value = "";
  el("setup-qr").src = reply.qr;
  el("setup-key").textContent = reply.key;
  showLoginStep("setup-code-form");
});

function fillCodes(listId, codes) {
  el(listId).replaceChildren(...codes.map((code) => {
    const item = document.createElement("li");
    item.textContent = code;
    return item;
  }));
}

onSubmit("setup-code-form", "setup-code-error", async () => {
  const reply = await post("/setup/finish", { code: el("setup-code").value });
  sessionInfo.setup_needed = false;
  fillCodes("recovery-list", reply.recovery_codes);
  showLoginStep("recovery-step");
});

el("recovery-done-btn").addEventListener("click", () => {
  el("recovery-list").replaceChildren();
  enterApp();
});

const fromB64 = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const toB64 = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const passkeysWork = () => !!(window.PublicKeyCredential && window.isSecureContext);

el("passkey-btn").addEventListener("click", async () => {
  sayError("passkey-error", "");
  try {
    const req = await post("/login/passkey/options");
    const cred = await navigator.credentials.get({ publicKey: {
      challenge: fromB64(req.challenge),
      rpId: req.rp_id,
      allowCredentials: req.ids.map((id) => ({ type: "public-key", id: fromB64(id) })),
      userVerification: "required",
      timeout: 120000,
    } });
    await post("/login/passkey", {
      id: toB64(cred.rawId),
      client_data_json: toB64(cred.response.clientDataJSON),
      authenticator_data: toB64(cred.response.authenticatorData),
      signature: toB64(cred.response.signature),
    });
    await enterApp();
  } catch (err) {
    sayError("passkey-error", err.name === "NotAllowedError" ? "The passkey was not used. Try again" : err.message);
  }
});

async function change(action, extra) {
  return post("/account", { action, ...extra });
}

async function showSigninSettings() {
  const info = await apiJson("/account");
  showScreen("signin-settings-screen");
  el("confirm-form").hidden = info.confirmed;
  for (const node of document.querySelectorAll("[data-needs-confirm]")) node.disabled = !info.confirmed;
  el("passkey-add-btn").disabled = !info.confirmed || !passkeysWork();
  if (!passkeysWork()) sayError("passkey-add-error", "Passkeys need the site to be opened over https.");
  el("site-address").value = info.origin;
  el("recovery-left").textContent = `${info.recovery_left} of 10 recovery codes left.`;
  el("passkey-list").replaceChildren(...info.passkeys.map((key) => passkeyRow(key, info.confirmed)));
  if (!info.passkeys.length) {
    const none = document.createElement("li");
    none.textContent = "No passkeys yet.";
    el("passkey-list").append(none);
  }
  (info.confirmed ? el("signin-settings-close") : el("confirm-password")).focus();
}

function passkeyRow(key, confirmed) {
  const row = document.createElement("li");
  const name = document.createElement("span");
  name.textContent = key.name;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "danger-btn";
  remove.textContent = "Remove";
  remove.setAttribute("aria-label", `Remove passkey ${key.name}`);
  remove.disabled = !confirmed;
  remove.addEventListener("click", async () => {
    try {
      await change("passkey_remove", { value: key.id });
      await showSigninSettings();
    } catch (err) {
      sayError("passkey-add-error", err.message);
    }
  });
  row.append(name, remove);
  return row;
}

el("signin-settings-btn").addEventListener("click", () => {
  el("settings-menu").hidden = true;
  el("settings-btn").setAttribute("aria-expanded", "false");
  showSigninSettings().catch((err) => showFailure(err.message));
});

el("locked-export-btn").addEventListener("click", () => {
  el("settings-menu").hidden = true;
  el("settings-btn").setAttribute("aria-expanded", "false");
  showScreen("locked-export-screen");
  el("locked-export-password").focus();
});

function closeLockedExport() {
  showApp();
  el("settings-btn").focus();
}

el("locked-export-close").addEventListener("click", closeLockedExport);

onSubmit("locked-export-form", "locked-export-error", async () => {
  const password = el("locked-export-password").value;
  if (password !== el("locked-export-repeat").value) throw new Error("The passwords do not match");
  let res;
  try {
    res = await api("/export-locked", { method: "POST", body: JSON.stringify({ password }) });
  } catch (err) {
    if (err.message === "not logged in") return;
    throw new Error("Could not reach the server");
  }
  if (!res.ok) {
    const reply = await res.json().catch(() => ({}));
    throw new Error(reply.error || "Something went wrong");
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(await res.blob());
  link.download = name ? name[1] : "notes-locked.zip";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  closeLockedExport();
});

el("signin-settings-close").addEventListener("click", () => {
  for (const id of ["new-recovery-list", "totp-form"]) el(id).hidden = true;
  showApp();
});

onSubmit("confirm-form", "confirm-error", async () => {
  await post("/account/confirm", { password: el("confirm-password").value, code: el("confirm-code").value });
  el("confirm-password").value = "";
  el("confirm-code").value = "";
  await showSigninSettings();
});

function onClick(buttonId, errorId, work) {
  el(buttonId).addEventListener("click", async () => {
    sayError(errorId, "");
    el(buttonId).disabled = true;
    try {
      await work();
    } catch (err) {
      sayError(errorId, err.message);
    } finally {
      el(buttonId).disabled = false;
    }
  });
}

onClick("passkey-add-btn", "passkey-add-error", async () => {
  const name = el("passkey-name").value.trim() || "Passkey";
  const req = await change("passkey_options");
  let cred;
  try {
    cred = await navigator.credentials.create({ publicKey: {
      challenge: fromB64(req.challenge),
      rp: { id: req.rp_id, name: "Notespice" },
      user: { id: fromB64(req.user_id), name: req.username, displayName: req.username },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      excludeCredentials: req.ids.map((id) => ({ type: "public-key", id: fromB64(id) })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      attestation: "none",
      timeout: 120000,
    } });
  } catch (err) {
    throw new Error(err.name === "NotAllowedError" ? "The passkey was not made. Try again" : err.message);
  }
  await change("passkey_add", { passkey: {
    name,
    id: toB64(cred.rawId),
    public_key: toB64(cred.response.getPublicKey()),
    algorithm: cred.response.getPublicKeyAlgorithm(),
    client_data_json: toB64(cred.response.clientDataJSON),
    authenticator_data: toB64(cred.response.getAuthenticatorData()),
  } });
  el("passkey-name").value = "";
  sessionInfo.has_passkeys = true;
  await showSigninSettings();
});

onClick("totp-change-btn", "totp-error", async () => {
  const reply = await change("authenticator_begin");
  el("totp-qr").src = reply.qr;
  el("totp-key").textContent = reply.key;
  el("totp-form").hidden = false;
  el("totp-code").focus();
});

onSubmit("totp-form", "totp-error", async () => {
  await change("authenticator_finish", { code: el("totp-code").value });
  el("totp-code").value = "";
  el("totp-form").hidden = true;
});

onClick("recovery-new-btn", "recovery-error", async () => {
  const reply = await change("recovery_codes");
  fillCodes("new-recovery-list", reply.recovery_codes);
  el("new-recovery-list").hidden = false;
  el("recovery-left").textContent = "Keep these new codes somewhere safe. The old ones no longer work.";
});

onSubmit("password-form", "password-error", async () => {
  await change("password", { value: el("new-password").value });
  el("new-password").value = "";
});

el("site-address").addEventListener("change", async () => {
  sayError("address-error", "");
  try {
    const reply = await change("site_address", { value: el("site-address").value });
    el("site-address").value = reply.origin;
  } catch (err) {
    sayError("address-error", err.message);
  }
});

el("sign-out-others-btn").addEventListener("click", () => change("sign_out_others").catch((err) => showFailure(err.message)));

el("logout-btn").addEventListener("click", async () => {
  await flushPendingSave();
  await fetch("/api/logout", { method: "POST" });
  currentTitle = null;
  showLogin();
});


function downloadBlob(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const menus = [];
function closeMenu(btn, menu) {
  if (menu.hidden) return;
  const hadFocus = menu.contains(document.activeElement);
  menu.hidden = true;
  btn.setAttribute("aria-expanded", "false");
  if (hadFocus) btn.focus();
}
function closeMenus() {
  menus.forEach(([btn, menu]) => closeMenu(btn, menu));
}
function wireMenu(btn, menu, staysOpen) {
  menus.push([btn, menu]);
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = menu.hidden;
    closeMenus();
    if (!opening) return;
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
  });
  if (staysOpen) menu.addEventListener("click", (e) => e.stopPropagation());
  menu.addEventListener("focusout", (e) => {
    if (e.relatedTarget && !menu.contains(e.relatedTarget) && e.relatedTarget !== btn) closeMenu(btn, menu);
  });
}
wireMenu(el("note-menu-btn"), el("note-menu"), false);
wireMenu(el("settings-btn"), el("settings-menu"), true);
document.addEventListener("click", (e) => {
  if (!e.target.closest("select")) closeMenus();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeMenus();
});

el("note-menu").addEventListener("click", (e) => {
  const btn = e.target.closest(".export-menu-item");
  if (!btn || !currentTitle) return;
  const format = btn.dataset.format;
  if (format === "md") {
    downloadBlob(currentTitle + ".md", currentMarkdown(), "text/markdown;charset=utf-8");
  } else if (format === "pdf") {
    el("print-note").innerHTML = mdToHtml(currentMarkdown());
    const previousTitle = document.title;
    document.title = currentTitle;
    window.print();
    document.title = previousTitle;
    el("print-note").innerHTML = "";
  }
});

el("export-btn").addEventListener("click", () => {
  window.location.href = "/api/export";
});

el("import-btn").addEventListener("click", () => el("import-file-input").click());

el("import-file-input").addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;

  const form = new FormData();
  form.append("file", file);
  try {
    const res = await fetch("/api/import", { method: "POST", body: form });
    if (res.status === 401) {
      showLogin();
      return;
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: "import failed" }));
      showFailure(body.error || "The import failed.");
      return;
    }
    const { imported_notes, imported_files } = await res.json();
    clearFailure();
    await loadNotes();
  } catch (err) {
    showFailure(err.message);
  }
});

let sidebarPinned = true;

function isNarrow() {
  return window.innerWidth <= 700;
}
function setSidebarOpen(open) {
  document.querySelector(".sidebar").classList.toggle("collapsed", !open);
  el("sidebar-backdrop").classList.toggle("visible", open);
  el("menu-toggle-btn").setAttribute("aria-expanded", String(open));
}
el("sidebar-backdrop").addEventListener("click", () => setSidebarOpen(false));
el("menu-toggle-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  const sidebar = document.querySelector(".sidebar");
  setSidebarOpen(sidebar.classList.contains("collapsed"));
});
el("pin-btn").addEventListener("click", () => {
  sidebarPinned = !sidebarPinned;
  el("pin-btn").classList.toggle("active", sidebarPinned);
  el("pin-btn").setAttribute("aria-pressed", String(sidebarPinned));
  if (sidebarPinned) setSidebarOpen(true);
});
document.querySelector(".editor-pane").addEventListener("click", () => {
  if (!sidebarPinned) setSidebarOpen(false);
});
setSidebarOpen(!isNarrow());

async function loadNotes() {
  allNotes = await apiJson("/notes");
  renderNoteList(allNotes);
  if (!currentTitle && allNotes.length) {
    await openNote(allNotes[0].title);
  } else if (!allNotes.length) {
    el("empty-state").hidden = false;
  }
}

async function togglePin(title, pinned) {
  await apiJson(`/notes/${encodeURIComponent(title)}/pin`, {
    method: "POST",
    body: JSON.stringify({ pinned }),
  });
  allNotes = await apiJson("/notes");
  renderNoteList(allNotes);
}

const byTitle = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const SORTS = {
  used: { label: "Last used", compare: null },
  edited: { label: "Last edited", compare: (a, b) => b.modified - a.modified },
  oldest: { label: "Oldest edit first", compare: (a, b) => a.modified - b.modified },
  az: { label: "A to Z", compare: (a, b) => byTitle.compare(a.title, b.title) },
  za: { label: "Z to A", compare: (a, b) => byTitle.compare(b.title, a.title) },
  longest: { label: "Longest first", compare: (a, b) => b.size - a.size },
  shortest: { label: "Shortest first", compare: (a, b) => a.size - b.size },
};
const SORT_CHOICES = Object.keys(SORTS).map((key) => [key, SORTS[key].label]);
let sortKey = window.NotespiceLook.pref("sort", SORT_CHOICES);

function sortNotes(notes, key) {
  const compare = SORTS[key] && SORTS[key].compare;
  if (!compare) return notes.slice();
  const pinned = notes.filter((n) => n.pinned).sort(compare);
  return pinned.concat(notes.filter((n) => !n.pinned).sort(compare));
}

function dateLabel(seconds, now, locale) {
  const then = new Date(seconds * 1000);
  const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(then)) / 86400000);
  if (days === 0) return "Today, " + then.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (days === 1) return "Yesterday";
  if (days > 1 && days < 7) return then.toLocaleDateString(locale, { weekday: "long" });
  const format = { day: "numeric", month: "short" };
  if (then.getFullYear() !== now.getFullYear()) format.year = "numeric";
  return then.toLocaleDateString(locale, format);
}

(function buildSortSelect() {
  const select = el("sort-select");
  SORT_CHOICES.forEach(([key, label]) => {
    const opt = document.createElement("option");
    opt.value = key;
    opt.textContent = label;
    select.appendChild(opt);
  });
  select.value = sortKey;
  select.addEventListener("change", () => {
    sortKey = select.value;
    window.NotespiceLook.savePref("sort", sortKey);
    renderNoteList(allNotes);
  });
})();

function noteListHeading(text) {
  const heading = document.createElement("li");
  heading.className = "note-list-heading small-label";
  heading.textContent = text;
  return heading;
}

function noteListItem(note, now) {
  const li = document.createElement("li");
  li.className = "note-list-item";
  li.dataset.title = note.title;
  const active = note.title === currentTitle;
  if (active) li.classList.add("active");

  const open = document.createElement("button");
  open.type = "button";
  open.className = "note-list-open";
  if (active) open.setAttribute("aria-current", "true");
  const titleSpan = document.createElement("span");
  titleSpan.className = "note-list-title";
  titleSpan.textContent = note.title;
  const dateSpan = document.createElement("span");
  dateSpan.className = "note-list-date";
  dateSpan.textContent = dateLabel(note.modified, now);
  open.append(titleSpan, dateSpan);
  open.addEventListener("click", () => openFromList(note.title));
  li.appendChild(open);

  const pinBtn = document.createElement("button");
  pinBtn.className = "icon-btn note-pin-btn";
  pinBtn.type = "button";
  pinBtn.innerHTML = ICONS.pin;
  pinBtn.setAttribute("aria-label", "Pin " + note.title);
  pinBtn.setAttribute("aria-pressed", String(!!note.pinned));
  if (note.pinned) pinBtn.classList.add("active");
  pinBtn.addEventListener("click", () => {
    togglePin(note.title, !note.pinned).catch((err) => showFailure(err.message));
  });
  li.appendChild(pinBtn);
  return li;
}

async function openFromList(title) {
  const fromResults = el("search-popup").contains(document.activeElement);
  try {
    if (!(await openNote(title))) return;
  } catch (e) {
    showFailure(e.message);
    return;
  }
  closeSearchPopup();
  const closing = isNarrow() && !sidebarPinned;
  if (closing) setSidebarOpen(false);
  if (fromResults || closing) el(mode === "wysiwyg" ? "wysiwyg-editor" : "raw-textarea").focus();
}

el("note-list").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const item = document.activeElement.closest(".note-list-item");
  const items = Array.from(el("note-list").querySelectorAll(".note-list-item"));
  const next = item && items[items.indexOf(item) + (e.key === "ArrowDown" ? 1 : -1)];
  if (!next) return;
  e.preventDefault();
  next.querySelector(".note-list-open").focus();
});

function renderNoteList(notes) {
  const list = el("note-list");
  const had = list.contains(document.activeElement) && document.activeElement.closest(".note-list-item");
  const refocus = had && [had.dataset.title, document.activeElement.classList.contains("note-pin-btn") ? ".note-pin-btn" : ".note-list-open"];
  list.innerHTML = "";
  const ordered = sortNotes(notes, sortKey);
  const now = new Date();

  const pinnedCount = ordered.findIndex((n) => !n.pinned);
  const splitAt = pinnedCount === -1 ? ordered.length : pinnedCount;
  const grouped = splitAt > 0 && splitAt < ordered.length;

  ordered.forEach((note, i) => {
    if (grouped && i === 0) list.appendChild(noteListHeading("Pinned"));
    if (grouped && i === splitAt) list.appendChild(noteListHeading("Notes"));
    list.appendChild(noteListItem(note, now));
  });
  if (refocus) {
    const item = Array.from(list.children).find((li) => li.dataset.title === refocus[0]);
    if (item) item.querySelector(refocus[1]).focus();
  }
}

let searchRun = 0;

function closeSearchPopup() {
  el("search-popup").hidden = true;
  el("search-box").setAttribute("aria-expanded", "false");
}

function resultButton(title) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "result-item";
  item.textContent = title;
  item.addEventListener("click", () => openFromList(title));
  return item;
}

async function showSearchPopup() {
  const query = el("search-box").value.trim();
  const run = ++searchRun;
  if (!query) {
    closeSearchPopup();
    return;
  }
  const words = query.toLowerCase().split(/\s+/);
  const inTitle = sortNotes(allNotes, sortKey)
    .filter((n) => words.every((w) => n.title.toLowerCase().includes(w)))
    .map((n) => n.title);
  let inText = [];
  try {
    inText = (await apiJson(`/search?q=${encodeURIComponent(query)}`)).map((m) => m.title);
  } catch (err) {
    if (err.message === "not logged in") return;
  }
  if (run !== searchRun || el("search-box").value.trim() !== query) return;
  const titles = new Set(inTitle);
  inText = inText.filter((t) => !titles.has(t));
  const popup = el("search-popup");
  const parts = inTitle.map(resultButton);
  if (inTitle.length && inText.length) {
    const rule = document.createElement("div");
    rule.className = "result-rule";
    rule.setAttribute("role", "separator");
    parts.push(rule);
  }
  parts.push(...inText.map(resultButton));
  if (!parts.length) {
    const none = document.createElement("p");
    none.className = "result-none";
    none.textContent = "No matches";
    parts.push(none);
  }
  popup.replaceChildren(...parts);
  popup.hidden = false;
  el("search-box").setAttribute("aria-expanded", "true");
}

let searchDebounce = null;
el("search-box").addEventListener("input", () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(showSearchPopup, 150);
});

el("search-box").addEventListener("focus", () => {
  if (el("search-box").value.trim() && el("search-popup").hidden) showSearchPopup();
});
el("search-box").addEventListener("click", () => {
  if (el("search-box").value.trim() && el("search-popup").hidden) showSearchPopup();
});

function searchKeys(e) {
  const popup = el("search-popup");
  const items = Array.from(popup.querySelectorAll(".result-item"));
  const at = items.indexOf(document.activeElement);
  if (e.key === "Escape" && !popup.hidden) {
    e.preventDefault();
    closeSearchPopup();
    el("search-box").focus();
  } else if (e.key === "ArrowDown" && !popup.hidden && items.length) {
    e.preventDefault();
    items[Math.min(at + 1, items.length - 1)].focus();
  } else if (e.key === "ArrowUp" && at !== -1) {
    e.preventDefault();
    (at === 0 ? el("search-box") : items[at - 1]).focus();
  } else if (e.key === "Enter" && e.target === el("search-box")) {
    e.preventDefault();
    if (items.length) items[0].click();
  }
}
el("search-box").addEventListener("keydown", searchKeys);
el("search-popup").addEventListener("keydown", searchKeys);

document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".search-wrap")) closeSearchPopup();
});
el("search-popup").addEventListener("focusout", (e) => {
  if (!e.relatedTarget || !e.relatedTarget.closest(".search-wrap")) closeSearchPopup();
});

function isTypingTarget(node) {
  if (!node) return false;
  if (node.tagName === "INPUT" || node.tagName === "TEXTAREA" || node.tagName === "SELECT") return true;
  return !!node.isContentEditable;
}
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && !isTypingTarget(document.activeElement) && !el("app-screen").hidden) {
    e.preventDefault();
    el("search-box").focus();
  }
});

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const stripFillers = (s) => s.replace(/\u200B/g, "");

const MD_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const MD_ENTITY = /&(#\d{1,7}|#x[\da-f]{1,6}|amp|lt|gt|quot|apos);/i;
const MD_ENTITY_AHEAD = new RegExp("^" + MD_ENTITY.source, "i");
const MD_ESCAPE_OR_CODE = new RegExp("\\\\(" + MD_PUNCT.source + ")|(?<!`)(`+)([\\s\\S]*?[^`])\\2(?!`)|" + MD_ENTITY.source, "gi");
const MD_TEXT_SPECIALS = /[\\`*~_&[\]]|<(?=[a-z/!?])/gi;
const ENTITY_NAMES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntity(name) {
  const lower = name.toLowerCase();
  if (ENTITY_NAMES[lower]) return ENTITY_NAMES[lower];
  const code = lower[1] === "x" ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
  return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "\uFFFD";
}

function needsEscape(text, ch, at) {
  const prev = text[at - 1], next = text[at + 1];
  if (ch === "\\") return next === undefined || MD_PUNCT.test(next);
  if (ch === "*") return !(prev && next && /\s/.test(prev) && /\s/.test(next));
  if (ch === "~") return prev === undefined || next === undefined || prev === "~" || next === "~";
  if (ch === "_") return !(prev && next && /[\p{L}\p{N}]/u.test(prev) && /[\p{L}\p{N}]/u.test(next));
  if (ch === "&") return MD_ENTITY_AHEAD.test(text.slice(at, at + 12));
  return true;
}

function escapeMdText(text) {
  return text.replace(MD_TEXT_SPECIALS, (ch, at) => (needsEscape(text, ch, at) ? "\\" + ch : ch));
}

function escapeLineStarts(text) {
  return text.split("\n").map((line) => line
    .replace(/^(#{1,6}\s)/, "\\$1")
    .replace(/^>/, "\\>")
    .replace(/^(\s*)([-+*]\s)/, "$1\\$2")
    .replace(/^---(\s*)$/, "\\---$1")
    .replace(/^(\s*\d+)\.(\s)/, "$1\\.$2")
    .replace(/^\\\[\^([^\]\\]+)\\\]:/, "[^$1]:")).join("\n");
}

function sanitizeUrl(url) {
  const trimmed = (url || "").trim();
  const scheme = trimmed.replace(/[\u0000-\u0020\u007f-\u009f\s]/g, "").match(/^([a-z][a-z0-9+.-]*):/i);
  return !scheme || /^(https?|mailto)$/i.test(scheme[1]) ? trimmed : "#";
}

const LINK_DEST = "\\(((?:[^()]|\\([^()]*\\))+)\\)";
const IMAGE_MD = new RegExp("!\\[([^\\]]*)\\]" + LINK_DEST, "g");
const LINK_MD = new RegExp("\\[([^\\]]+)\\]" + LINK_DEST, "g");
const LINK_TITLE = /^(\S+)\s+&quot;((?:(?!&quot;)[\s\S])*)&quot;$/;
const PLACEHOLDER = /\u0000(\d+)\u0000/;

function unescapeHtml(s) {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

const attr = (name, value) => " " + name + '="' + escapeHtml(value) + '"';
const urlAttr = (name, value) => attr(name, sanitizeUrl(value));

function inlineMdToHtml(text) {
  const kept = [];
  const plain = [];
  const keep = (html, asText) => {
    kept.push(html);
    plain.push(asText);
    return "\u0000" + (kept.length - 1) + "\u0000";
  };
  const toPlain = (s) => s.split(new RegExp(PLACEHOLDER.source)).map((part, i) => (i % 2 ? plain[+part] : unescapeHtml(part))).join("");
  const linkAttrs = (dest, name) => {
    const m = dest.match(LINK_TITLE);
    return urlAttr(name, toPlain(m ? m[1] : dest)) + (m && m[2] ? attr("title", toPlain(m[2])) : "");
  };
  const src = text.replace(/\u0000/g, "\uFFFD").replace(MD_ESCAPE_OR_CODE, (_, ch, ticks, code, entity) => {
    if (ch !== undefined) return keep(escapeHtml(ch), ch);
    if (entity !== undefined) return keep(escapeHtml(decodeEntity(entity)), decodeEntity(entity));
    const inner = /^ .*\S.* $/s.test(code) ? code.slice(1, -1) : code;
    return keep("<code>" + escapeHtml(inner) + "</code>", inner);
  });
  let html = escapeHtml(src);
  html = html.replace(IMAGE_MD, (_, alt, dest) => keep("<img" + linkAttrs(dest, "src") + attr("alt", toPlain(alt)) + ">", toPlain(alt)));
  html = html.replace(/\[\^([^\]]+)\]/g, (_, id) => {
    const name = toPlain(id);
    return keep('<sup class="footnote-ref"' + attr("data-fn", name) + ">" + escapeHtml(name) + "</sup>", name);
  });
  html = html.replace(LINK_MD, (_, label, dest) => keep("<a" + linkAttrs(dest, "href") + ">", "") + label + keep("</a>", ""));
  html = html.replace(/\*\*(?=\S)((?:[^*]|\*(?!\*))+)(?<=\S)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/~~(?=\S)([^~]+)(?<=\S)~~/g, "<del>$1</del>");
  html = html.replace(/\*(?=\S)([^*]+)(?<=\S)\*/g, "<em>$1</em>");
  const restore = new RegExp(PLACEHOLDER.source, "g");
  while (restore.test(html)) html = html.replace(restore, (_, i) => kept[+i]);
  return html;
}

function wrapMd(inner, mark) {
  return inner.split(/(\n+(?:<br>\n)*)/).map((part, i) => {
    if (i % 2) return part;
    const m = part.match(/^(\s*)([\s\S]*?)(\s*)$/);
    return m[2] ? m[1] + mark + m[2] + mark + m[3] : part;
  }).join("");
}

function longestRun(text, ch) {
  return (text.match(new RegExp(ch + "+", "g")) || []).reduce((n, run) => Math.max(n, run.length), 0);
}

function codeSpan(text) {
  const ticks = "`".repeat(longestRun(text, "`") + 1);
  const pad = /^`|`$/.test(text) ? " " : "";
  return ticks + pad + text + pad + ticks;
}

const SOFT_BREAK = '<br class="soft">';

function breaksToMd(run, out) {
  if (run.length > 1) return out + "\n\n" + "<br>\n".repeat(run.length - 2);
  if (run[0].classList.contains("soft")) return out.replace(/[ \t]+$/, "") + "\n";
  return out + "  \n";
}

const titleMd = (node) => (node.getAttribute("title") ? ' "' + node.getAttribute("title").replace(/"/g, "") + '"' : "");

function inlineElementToMd(child, tag, raw) {
  const inner = inlineNodeToMd(child, raw || tag === "code");
  const innerVisible = stripFillers(inner.replace(/\s/g, "")) !== "";
  if (tag === "strong" || tag === "b") return innerVisible ? wrapMd(inner, "**") : inner;
  if (tag === "em" || tag === "i") return innerVisible ? wrapMd(inner, "*") : inner;
  if (tag === "del" || tag === "s" || tag === "strike") return innerVisible ? wrapMd(inner, "~~") : inner;
  if (tag === "code") return innerVisible ? codeSpan(inner) : inner;
  if (tag === "a") return "[" + inner + "](" + child.getAttribute("href") + titleMd(child) + ")";
  if (tag === "img") return "![" + (child.getAttribute("alt") || "").replace(/[\\[\]`]/g, "\\$&") + "](" + child.getAttribute("src") + titleMd(child) + ")";
  if (tag === "sup" && child.classList.contains("footnote-ref")) return "[^" + child.getAttribute("data-fn") + "]";
  if (tag === "ul" || tag === "ol" || (tag === "input" && child.type === "checkbox")) return "";
  return inner;
}

function inlineNodeToMd(node, raw) {
  let out = "";
  const children = Array.from(node.childNodes);
  let i = 0;
  while (i < children.length) {
    const child = children[i];
    if (child.nodeName === "BR") {
      const run = [];
      while (i < children.length && children[i].nodeName === "BR") run.push(children[i++]);
      out = breaksToMd(run, out);
      continue;
    }
    if (child.nodeType === 3) {
      const text = child.textContent.replace(/\u00A0/g, " ");
      out += raw ? text : escapeMdText(text);
    } else if (child.nodeType === 1) {
      out += inlineElementToMd(child, child.tagName.toLowerCase(), raw);
    }
    i++;
  }
  return out;
}

function inlineOnly(node) {
  const clone = node.cloneNode(true);
  clone.querySelectorAll("ul, ol").forEach((n) => n.remove());
  const cb = clone.querySelector('input[type="checkbox"]');
  if (cb) cb.remove();
  return inlineNodeToMd(clone).replace(/^\s+/, "");
}

const HEADING_PATTERNS = [
  [/^######\s+/, "h6"], [/^#####\s+/, "h5"], [/^####\s+/, "h4"],
  [/^###\s+/, "h3"], [/^##\s+/, "h2"], [/^#\s+/, "h1"],
];

const FENCE_OPEN = /^(\s*)(`{3,})(.*)$/;
const TABLE_ROW = /^\|.*\|\s*$/;
const TABLE_SEP = /^\|[\s:|-]+\|\s*$/;
const FOOTNOTE_DEF = /^\[\^([^\]]+)\]:\s*(.*)$/;
const CALLOUT_START = /^>\s?\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i;
const QUOTE_LINE = /^>\s?/;
const RULE_LINE = /^(---|\*\*\*)\s*$/;
const LIST_ITEM = /^(\s*)([-*]|\d+\.)\s+(.*)$/;
const BR_LINE = /^<br\s*\/?>$/i;
const breakCount = (sep) => (sep ? sep.split("<br").length - 1 : 0);
const HARD_BREAK = /(  +|\\)$/;
const TABLE_ALIGNS = { left: ":---", center: ":---:", right: "---:" };

function isBlockStart(line, next) {
  if (FENCE_OPEN.test(line)) return true;
  if (TABLE_ROW.test(line) && next !== undefined && TABLE_SEP.test(next)) return true;
  if (HEADING_PATTERNS.some((p) => p[0].test(line))) return true;
  return FOOTNOTE_DEF.test(line) || QUOTE_LINE.test(line) || RULE_LINE.test(line) || LIST_ITEM.test(line);
}

function srcAttr(ctx, start, end, parts) {
  if (!ctx.source) return "";
  ctx.source.blocks.push({ start, end, parts });
  return ' data-src="' + (ctx.source.blocks.length - 1) + '"';
}

function closeListsTo(ctx, indent) {
  const stack = ctx.stack;
  while (stack.length && stack[stack.length - 1].indent >= indent) {
    const frame = stack.pop();
    if (frame.liOpen) ctx.html += "</li>";
    ctx.html += "</" + frame.type + ">";
    if (stack.length && stack[stack.length - 1].liOpen) {
      ctx.html += "</li>";
      stack[stack.length - 1].liOpen = false;
    }
  }
  if (!stack.length) ctx.listBlock = null;
}
const closeAllLists = (ctx) => closeListsTo(ctx, -1);

function readFence(ctx, i) {
  const fence = ctx.lines[i].match(FENCE_OPEN);
  if (!fence) return -1;
  closeAllLists(ctx);
  const start = i;
  const lang = fence[3].trim();
  const closer = new RegExp("^\\s*`{" + fence[2].length + ",}\\s*$");
  const indent = new RegExp("^\\s{0," + fence[1].length + "}");
  const code = [];
  i++;
  while (i < ctx.lines.length && !closer.test(ctx.lines[i])) { code.push(ctx.lines[i].replace(indent, "")); i++; }
  i = Math.min(i + 1, ctx.lines.length);
  const text = code.join("\n") + (code.length > 1 && code[code.length - 1] === "" ? "\n" : "");
  ctx.html += "<pre" + srcAttr(ctx, start, i) + (lang ? ' data-lang="' + escapeHtml(lang) + '"' : "") + "><code>" + escapeHtml(text) + "</code></pre>";
  return i;
}

function tableAlign(cell) {
  if (/^:-+:$/.test(cell)) return "center";
  if (/^:-+$/.test(cell)) return "left";
  return /^-+:$/.test(cell) ? "right" : "none";
}

function readTable(ctx, i) {
  const lines = ctx.lines;
  if (!TABLE_ROW.test(lines[i]) || i + 1 >= lines.length || !TABLE_SEP.test(lines[i + 1])) return -1;
  closeAllLists(ctx);
  const start = i;
  const headerCells = tableCells(lines[i]);
  const aligns = tableCells(lines[i + 1]).map(tableAlign);
  i += 2;
  const rows = [];
  while (i < lines.length && TABLE_ROW.test(lines[i])) rows.push(tableCells(lines[i++]));
  const alignAttr = aligns.some((a) => a !== "none") ? ' data-align="' + aligns.join(" ") + '"' : "";
  ctx.html += "<table" + srcAttr(ctx, start, i) + alignAttr + "><thead><tr>" + headerCells.map((c) => "<th>" + inlineMdToHtml(c) + "</th>").join("") + "</tr></thead><tbody>";
  rows.forEach((r) => { ctx.html += "<tr>" + r.map((c) => "<td>" + inlineMdToHtml(c) + "</td>").join("") + "</tr>"; });
  ctx.html += "</tbody></table>";
  return i;
}

function readHeading(ctx, i) {
  const raw = ctx.lines[i];
  const hit = HEADING_PATTERNS.find((p) => p[0].test(raw));
  if (!hit) return -1;
  closeAllLists(ctx);
  ctx.html += "<" + hit[1] + srcAttr(ctx, i, i + 1) + ">" + inlineMdToHtml(raw.replace(hit[0], "")) + "</" + hit[1] + ">";
  return i + 1;
}

function readFootnoteDef(ctx, i) {
  const m = ctx.lines[i].match(FOOTNOTE_DEF);
  if (!m) return -1;
  closeAllLists(ctx);
  ctx.footnotes.push({ id: m[1], html: inlineMdToHtml(m[2]) });
  if (ctx.source) ctx.source.blocks.push({ start: i, end: i + 1, fn: true });
  return i + 1;
}

function readCallout(ctx, i) {
  const lines = ctx.lines;
  if (!CALLOUT_START.test(lines[i])) return -1;
  closeAllLists(ctx);
  const start = i;
  const alertType = lines[i].match(/\[!(\w+)\]/i)[1].toUpperCase();
  const body = [lines[i].replace(/^>\s?\[!\w+\]\s*/i, "")];
  i++;
  while (i < lines.length && QUOTE_LINE.test(lines[i])) body.push(lines[i++].replace(QUOTE_LINE, ""));
  while (body.length && body[0].trim() === "") body.shift();
  while (body.length && body[body.length - 1].trim() === "") body.pop();
  const bodyText = body.map(inlineMdToHtml).join("<br>");
  ctx.html += '<div class="md-alert md-alert-' + alertType.toLowerCase() + '"' + srcAttr(ctx, start, i) + '><p class="md-alert-title" contenteditable="false">' +
    alertType.charAt(0) + alertType.slice(1).toLowerCase() + "</p><p>" + (bodyText || "<br>") + "</p></div>";
  return i;
}

function readQuote(ctx, i) {
  const lines = ctx.lines;
  if (!QUOTE_LINE.test(lines[i])) return -1;
  closeAllLists(ctx);
  const start = i;
  const quote = [];
  while (i < lines.length && QUOTE_LINE.test(lines[i])) quote.push(lines[i++].replace(QUOTE_LINE, ""));
  ctx.html += "<blockquote" + srcAttr(ctx, start, i) + "><p>" + quote.map(inlineMdToHtml).join("<br>") + "</p></blockquote>";
  return i;
}

function readRule(ctx, i) {
  if (!RULE_LINE.test(ctx.lines[i])) return -1;
  closeAllLists(ctx);
  ctx.html += "<hr" + srcAttr(ctx, i, i + 1) + ">";
  return i + 1;
}

function extendList(ctx, i) {
  const parts = ctx.listBlock.parts;
  ctx.listBlock.end = i + 1;
  if (parts.length) parts[parts.length - 1].end = i + 1;
}

function openList(ctx, i, indent, type, isCheck) {
  ctx.stack.push({ indent, type, liOpen: false });
  const top = ctx.stack.length === 1;
  ctx.html += "<" + type + (top ? srcAttr(ctx, i, i + 1, []) : "") + (isCheck ? ' class="task-list"' : "") + ">";
  if (top && ctx.source) ctx.listBlock = ctx.source.blocks[ctx.source.blocks.length - 1];
}

function readListItem(ctx, i) {
  const m = ctx.lines[i].match(LIST_ITEM);
  if (!m) return -1;
  const indent = m[1].length;
  const type = /\d+\./.test(m[2]) ? "ol" : "ul";
  const checkMatch = m[3].match(/^\[( |x|X)\]\s+(.*)$/);
  const stack = ctx.stack;
  closeListsTo(ctx, indent + 1);
  if (!stack.length || stack[stack.length - 1].indent < indent) {
    openList(ctx, i, indent, type, !!checkMatch);
  } else if (stack[stack.length - 1].indent === indent && stack[stack.length - 1].type !== type) {
    const old = stack.pop();
    if (old.liOpen) ctx.html += "</li>";
    ctx.html += "</" + old.type + ">";
    if (!stack.length) ctx.listBlock = null;
    openList(ctx, i, indent, type, !!checkMatch);
  }
  const top = stack[stack.length - 1];
  if (top.liOpen) ctx.html += "</li>";
  if (checkMatch) {
    ctx.html += '<li><label><input type="checkbox"' + (/x/i.test(checkMatch[1]) ? " checked" : "") + "> " + inlineMdToHtml(checkMatch[2]) + "</label>";
  } else {
    ctx.html += "<li>" + inlineMdToHtml(m[3]);
  }
  top.liOpen = true;
  if (ctx.listBlock) {
    if (stack.length === 1) ctx.listBlock.parts.push({ start: i, end: i + 1 });
    extendList(ctx, i);
  }
  return i + 1;
}

function readBlank(ctx, i) {
  if (ctx.lines[i].trim() !== "") return -1;
  closeAllLists(ctx);
  return i + 1;
}

function readContinuation(ctx, i) {
  const raw = ctx.lines[i];
  const top = ctx.stack[ctx.stack.length - 1];
  if (!top || !top.liOpen || !/^\s+\S/.test(raw) || isBlockStart(raw.trim())) return -1;
  ctx.html += " " + inlineMdToHtml(raw.trim());
  if (ctx.listBlock) extendList(ctx, i);
  return i + 1;
}

function readParagraph(ctx, i) {
  closeAllLists(ctx);
  const lines = ctx.lines;
  const start = i;
  const pending = (sep) => sep && sep.indexOf("<br>") === 0;
  let paraHtml = "";
  let sep = null;
  let claimed = false;
  const parts = [];
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      let j = i;
      while (j < lines.length && lines[j].trim() === "") j++;
      if (j >= lines.length || isBlockStart(lines[j], lines[j + 1])) {
        if (pending(sep)) paraHtml += sep;
        i = j;
        break;
      }
      sep = "<br><br>";
      i = j;
      continue;
    }
    if (isBlockStart(line, lines[i + 1]) && claimed) break;
    claimed = true;
    if (BR_LINE.test(line.trim())) {
      sep = (pending(sep) ? sep : "") + "<br>";
      i++;
      continue;
    }
    if (paraHtml === "" || breakCount(sep) >= 2) parts.push({ start: i, end: i + 1 });
    if (paraHtml !== "") paraHtml += sep === null ? SOFT_BREAK : sep;
    else if (pending(sep)) paraHtml += sep;
    parts[parts.length - 1].end = i + 1;
    const hardBreak = HARD_BREAK.test(line);
    paraHtml += inlineMdToHtml(line.replace(HARD_BREAK, ""));
    sep = hardBreak ? "<br>" : SOFT_BREAK;
    i++;
  }
  ctx.html += "<p" + srcAttr(ctx, start, i, parts) + ">" + paraHtml + "</p>";
  return i;
}

const BLOCK_READERS = [readFence, readTable, readHeading, readFootnoteDef, readCallout, readQuote, readRule,
  readListItem, readBlank, readContinuation, readParagraph];

function mdToHtmlInner(md, source) {
  const ctx = { lines: md.split("\n"), html: "", stack: [], footnotes: [], source, listBlock: null };
  let i = 0;
  while (i < ctx.lines.length) {
    const from = i;
    for (const read of BLOCK_READERS) {
      const next = read(ctx, i);
      if (next > i) { i = next; break; }
    }
    if (i === from) i++;
  }
  closeAllLists(ctx);
  if (ctx.footnotes.length) {
    ctx.html += '<div class="footnotes"' + (source ? ' data-src="fn"' : "") + "><hr><ol>";
    ctx.footnotes.forEach((fn) => { ctx.html += '<li id="fn-' + escapeHtml(fn.id) + '">' + fn.html + "</li>"; });
    ctx.html += "</ol></div>";
  }
  if (source) {
    source.lines = ctx.lines;
    source.blocks.forEach((b) => { while (b.end > b.start + 1 && ctx.lines[b.end - 1].trim() === "") b.end--; });
  }
  return ctx.html || "<p></p>";
}

function mdToHtml(md, source) {
  return mdToHtmlInner(md.replace(/\r\n?/g, "\n"), source);
}

const LINE_JOIN = /\s*\n\s*/g;
function oneLine(s) {
  return s.replace(LINE_JOIN, " ").trim();
}

function serializeList(listEl, depth, startAt) {
  const lines = [];
  const isOl = listEl.tagName.toLowerCase() === "ol";
  let n = startAt || 1;
  Array.from(listEl.children).forEach((child) => {
    const t = child.tagName.toLowerCase();
    if (t === "ul" || t === "ol") {
      lines.push(serializeList(child, depth + 1));
      return;
    }
    if (t !== "li") return;
    const li = child;
    const indent = "  ".repeat(depth);
    const cb = li.querySelector(':scope > label > input[type="checkbox"], :scope > input[type="checkbox"]');
    const text = oneLine(inlineOnly(li));
    if (cb) {
      lines.push(indent + "- [" + (cb.checked ? "x" : " ") + "] " + text);
    } else if (isOl) {
      lines.push(indent + (n++) + ". " + text);
    } else {
      lines.push(indent + "- " + text);
    }
    const nested = li.querySelector(":scope > ul, :scope > ol");
    if (nested) lines.push(serializeList(nested, depth + 1));
  });
  return lines.join("\n");
}

function tableCells(row) {
  return row.replace(/^\||\|\s*$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
}

function cellToMd(cell) {
  return oneLine(inlineOnly(cell)).replace(/(?<!\\)\|/g, "\\|");
}

function tableToMd(node) {
  const headerCells = Array.from(node.querySelectorAll("thead th"), cellToMd);
  const aligns = (node.getAttribute("data-align") || "").split(" ");
  const tlines = ["| " + headerCells.join(" | ") + " |", "| " + headerCells.map((_, c) => TABLE_ALIGNS[aligns[c]] || "---").join(" | ") + " |"];
  node.querySelectorAll("tbody tr").forEach((tr) => tlines.push("| " + Array.from(tr.querySelectorAll("td"), cellToMd).join(" | ") + " |"));
  return tlines.join("\n");
}

function quoteToMd(node) {
  const clone = node.cloneNode(true);
  clone.querySelectorAll("p + p").forEach((p) => p.before("\u0001\u0001"));
  clone.querySelectorAll("br").forEach((br) => br.replaceWith("\u0001"));
  const lines = stripFillers(inlineOnly(clone)).split("\u0001").map(oneLine);
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line ? "> " + line : ">")).join("\n");
}

function alertToMd(node) {
  const type = Array.from(node.classList).find((c) => c.indexOf("md-alert-") === 0).replace("md-alert-", "").toUpperCase();
  const bodyP = node.querySelector("p:not(.md-alert-title)");
  const bodyText = bodyP ? quoteToMd(bodyP) : "";
  return "> [!" + type + "]" + (/[^>\n]/.test(bodyText) ? "\n" + bodyText : "");
}

function footnotesToMd(node) {
  return Array.from(node.querySelectorAll("li"), (li) => "[^" + li.id.replace(/^fn-/, "") + "]: " + oneLine(inlineOnly(li))).join("\n");
}

function preToMd(node) {
  let codeText = "";
  (function walkPre(n) {
    n.childNodes.forEach((c) => {
      if (c.nodeType === 3) codeText += c.textContent;
      else if (c.nodeName === "BR") codeText += "\n";
      else if (c.nodeType === 1) walkPre(c);
    });
  })(node);
  codeText = stripFillers(codeText).replace(/\n$/, "");
  const marks = "`".repeat(Math.max(3, longestRun(codeText, "`") + 1));
  return marks + (node.getAttribute("data-lang") || "") + "\n" + (codeText ? codeText + "\n" : "") + marks;
}

const BLOCK_TAGS = ["P", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "BLOCKQUOTE", "PRE", "TABLE", "HR"];
const NESTED_BLOCK = new RegExp("^(" + BLOCK_TAGS.join("|") + ")$");
const BLOCK_SELECTOR = BLOCK_TAGS.join(", ").toLowerCase();

function mixedToMd(node) {
  const parts = [];
  let loose = document.createElement("div");
  const flushLoose = () => {
    const text = inlineOnly(loose);
    if (text) parts.push(escapeLineStarts(text));
    loose = document.createElement("div");
  };
  node.childNodes.forEach((child) => {
    if (!NESTED_BLOCK.test(child.nodeName)) { loose.appendChild(child.cloneNode(true)); return; }
    flushLoose();
    const wrapper = document.createElement("div");
    wrapper.appendChild(child.cloneNode(true));
    const nested = htmlToMd(wrapper);
    if (nested) parts.push(nested);
  });
  flushLoose();
  return parts.join("\n\n");
}

function paraToMd(node) {
  let leadingBrs = 0;
  for (let c = node.firstChild; c && c.nodeName === "BR"; c = c.nextSibling) leadingBrs++;
  const rest = node.cloneNode(true);
  for (let k = 0; k < leadingBrs; k++) rest.removeChild(rest.firstChild);
  const inline = escapeLineStarts(inlineOnly(rest)).replace(/\n+$/, "");
  if (!leadingBrs) return inline;
  const marks = "<br>\n".repeat(leadingBrs);
  return inline ? marks + inline : marks.replace(/\n$/, "");
}

function blockToMd(node) {
  const tag = node.tagName.toLowerCase();
  if (/^h[1-6]$/.test(tag)) return "#".repeat(+tag[1]) + " " + oneLine(inlineOnly(node));
  if (tag === "blockquote") return quoteToMd(node);
  if (tag === "hr") return "---";
  if (tag === "pre") return preToMd(node);
  if (tag === "ul" || tag === "ol") return serializeList(node, 0);
  if (tag === "table") return tableToMd(node);
  if (tag === "div" && node.classList.contains("md-alert")) return alertToMd(node);
  if (tag === "div" && node.classList.contains("footnotes")) return footnotesToMd(node);
  if (tag !== "p" && tag !== "div") return "";
  return node.querySelector(BLOCK_SELECTOR) ? mixedToMd(node) : paraToMd(node);
}

const LOOSE_TAGS = new Set(["BR", "STRONG", "B", "EM", "I", "DEL", "S", "STRIKE", "CODE", "A", "IMG", "SUP", "SPAN"]);

function htmlUnits(container) {
  const units = [];
  let loose = null;
  const flushLoose = () => {
    if (!loose) return;
    const text = stripFillers(inlineNodeToMd(loose)).replace(/^\s+|\s+$/g, "");
    if (text) units.push({ node: null, md: escapeLineStarts(text) });
    loose = null;
  };
  container.childNodes.forEach((node) => {
    if (node.nodeType === 3 || LOOSE_TAGS.has(node.nodeName)) {
      if (!loose) loose = document.createElement("div");
      loose.appendChild(node.cloneNode(true));
      return;
    }
    if (node.nodeType !== 1) return;
    flushLoose();
    units.push({ node, md: null });
  });
  flushLoose();
  return units;
}

function unitMd(u) {
  if (u.md === null) u.md = stripFillers(blockToMd(u.node));
  return u.md;
}

const srcLines = (src, from, to) => src.lines.slice(from, to);
const srcBlockText = (src, k) => srcLines(src, src.blocks[k].start, src.blocks[k].end).join("\n");

function paragraphParts(p) {
  const shape = { lead: 0, groups: [], seps: [], trail: 0 };
  let cur = null;
  let brs = [];
  p.childNodes.forEach((n) => {
    if (n.nodeName === "BR") { brs.push(n); return; }
    if (n.nodeType === 3 && n.textContent === "") return;
    if (cur === null) { shape.lead = brs.length; cur = []; }
    else if (brs.length >= 2) { shape.groups.push(cur); shape.seps.push(brs.length); cur = []; }
    else cur.push(...brs);
    cur.push(n);
    brs = [];
  });
  if (cur !== null) shape.groups.push(cur);
  if (cur === null) shape.lead = brs.length;
  else shape.trail = brs.length;
  return shape;
}

const nodesHtml = (nodes) => {
  const box = document.createElement("div");
  nodes.forEach((n) => box.appendChild(n.cloneNode(true)));
  return box.innerHTML;
};

function blockShape(node) {
  if (node.nodeName === "P") {
    const shape = paragraphParts(node);
    return { ...shape, keys: shape.groups.map(nodesHtml) };
  }
  const items = Array.from(node.children);
  return { lead: 0, trail: 0, groups: items.map((li) => [li]), seps: items.map(() => 0).slice(1), keys: items.map((li) => li.outerHTML) };
}

const breaksMd = (count) => "\n\n" + "<br>\n".repeat(Math.max(0, count - 2));

function keptPartsMd(node, k, src) {
  const block = src.blocks[k];
  const orig = src.shapes[k];
  const cur = blockShape(node);
  const n = cur.keys.length, m = orig.keys.length;
  let head = 0;
  while (head < n && head < m && cur.keys[head] === orig.keys[head]) head++;
  let tail = 0;
  while (tail < n - head && tail < m - head && cur.keys[n - 1 - tail] === orig.keys[m - 1 - tail]) tail++;
  if (!head && !tail) return null;
  const partText = (o) => srcLines(src, block.parts[o].start, block.parts[o].end).join("\n");
  const items = [];
  for (let c = 0; c < head; c++) items.push({ md: partText(c), o: c, c1: c });
  const middle = n - tail > head ? middlePartsMd(node, cur, head, n - tail, listMarkers(src, block, head, m - tail)) : "";
  if (middle) items.push({ md: middle, o: null, c1: n - tail - 1 });
  for (let c = n - tail; c < n; c++) items.push({ md: partText(c - n + m), o: c - n + m, c1: c });
  let text = "";
  if (items[0].o === 0 && cur.lead === orig.lead) text += srcLines(src, block.start, block.parts[0].start).map((l) => l + "\n").join("");
  else if (items[0].o !== null) text += "<br>\n".repeat(cur.lead);
  items.forEach((it, i) => {
    if (i) text += partsGap(src, block, orig, cur, items[i - 1], it, node.nodeName !== "P");
    text += it.md;
  });
  const last = items[items.length - 1];
  if (last.o === m - 1 && cur.trail === orig.trail) text += srcLines(src, block.parts[m - 1].end, block.end).map((l) => "\n" + l).join("");
  return text;
}

function partsGap(src, block, orig, cur, a, b, isList) {
  const count = cur.seps[a.c1];
  const at = a.o !== null ? a.o : b.o !== null ? b.o - 1 : -1;
  if (at >= 0 && at < orig.keys.length - 1 && orig.seps[at] === count) {
    return "\n" + srcLines(src, block.parts[at].end, block.parts[at + 1].start).map((l) => l + "\n").join("");
  }
  return isList ? "\n" : breaksMd(count);
}

function listMarkers(src, block, from, to) {
  const marker = (o) => {
    const m = o >= 0 && block.parts[o] && src.lines[block.parts[o].start].match(LIST_ITEM);
    return m ? m[2] : null;
  };
  return { each: Array.from({ length: Math.max(0, to - from) }, (_, i) => marker(from + i)), before: marker(from - 1) };
}

function middlePartsMd(node, cur, from, to, markers) {
  if (node.nodeName !== "P") {
    const list = node.cloneNode(false);
    cur.groups.slice(from, to).forEach(([li]) => list.appendChild(li.cloneNode(true)));
    const start = markers.before && /^\d/.test(markers.before) ? parseInt(markers.before, 10) + 1 : from + 1;
    const lines = serializeList(list, 0, start).split("\n");
    if (markers.each.length !== to - from || markers.each.includes(null)) {
      const bullet = [markers.before, ...markers.each].find((m) => m && !/^\d/.test(m));
      return lines.map((line) => (bullet && line.startsWith("- ") ? bullet + line.slice(1) : line)).join("\n");
    }
    let item = 0;
    return lines.map((line) => (/^(-|\d+\.) /.test(line) ? line.replace(/^(-|\d+\.)/, markers.each[item++]) : line)).join("\n");
  }
  const p = document.createElement("p");
  const brs = (count) => { for (let b = 0; b < count; b++) p.appendChild(document.createElement("br")); };
  if (from === 0) brs(cur.lead);
  for (let c = from; c < to; c++) {
    if (c > from) brs(cur.seps[c - 1]);
    cur.groups[c].forEach((n) => p.appendChild(n.cloneNode(true)));
  }
  return stripFillers(paraToMd(p));
}

function sourceUnits(units, src) {
  const seen = new Set();
  const out = [];
  const defs = [];
  let d = 0;
  const placeDefsBefore = (limit) => {
    while (d < defs.length && defs[d] < limit) out.push({ md: srcBlockText(src, defs[d]), k: defs[d++], kept: true });
  };
  forgetChanged(writerObserver.takeRecords());
  const fnKept = units.some((u) => u.node && u.node.getAttribute("data-src") === "fn" && htmlOfBlock(u.node) === src.snap.fn);
  if (fnKept) src.blocks.forEach((b, k) => { if (b.fn) defs.push(k); });
  units.forEach((u) => {
    const key = u.node ? u.node.getAttribute("data-src") : null;
    if (key === "fn" && fnKept) { placeDefsBefore(Infinity); return; }
    let k = key !== null && /^\d+$/.test(key) && !seen.has(key) ? +key : null;
    if (k !== null && (k >= src.blocks.length || src.blocks[k].fn)) k = null;
    if (k !== null) { seen.add(key); placeDefsBefore(k); }
    const kept = k !== null && htmlOfBlock(u.node) === src.snap[k];
    const partly = !kept && k !== null && src.shapes[k] ? keptPartsMd(u.node, k, src) : null;
    out.push({ node: u.node, md: kept ? srcBlockText(src, k) : partly !== null ? partly : unitMd(u), k, kept });
  });
  placeDefsBefore(Infinity);
  return out;
}

const blockCount = (md) => {
  const counted = { blocks: [] };
  mdToHtml(md, counted);
  return counted.blocks.length;
};

function gapBetween(a, b, src) {
  if (!src || a.k === null || b.k !== a.k + 1) return "\n\n";
  const gap = "\n" + srcLines(src, src.blocks[a.k].end, src.blocks[b.k].start).map((l) => l + "\n").join("");
  if ((a.kept && b.kept) || gap !== "\n") return gap;
  return blockCount(a.md + "\n" + b.md) === blockCount(a.md) + blockCount(b.md) ? gap : "\n\n";
}

function htmlToMd(container, src, positions) {
  let units = htmlUnits(container);
  units = (src ? sourceUnits(units, src) : units.map((u) => ({ node: u.node, md: unitMd(u), k: null, kept: false }))).filter((u) => u.md);
  while (units.length && !units[units.length - 1].kept && /^(<br>\n)*<br>$/.test(units[units.length - 1].md)) units.pop();
  if (!units.length) return src && !src.blocks.length ? src.lines.join("\n") : "";
  let text = src && units[0].k === 0 ? srcLines(src, 0, src.blocks[0].start).map((l) => l + "\n").join("") : "";
  units.forEach((u, i) => {
    if (i) text += gapBetween(units[i - 1], u, src);
    if (positions && u.node) positions.set(u.node, text.length);
    text += u.md;
  });
  const last = units[units.length - 1];
  if (src && last.k === src.blocks.length - 1) text += srcLines(src, src.blocks[last.k].end).map((l) => "\n" + l).join("");
  return text;
}

async function newNote() {
  let title = "Untitled";
  let n = 1;
  const existingTitles = new Set(allNotes.map((note) => note.title));
  while (existingTitles.has(title)) {
    n++;
    title = "Untitled " + n;
  }
  try {
    await apiJson("/notes", {
      method: "POST",
      body: JSON.stringify({ title, content: "" }),
    });
    await loadNotes();
    if (currentTitle !== title && !(await openNote(title))) return;
    if (isNarrow()) setSidebarOpen(false);
    el("title-input").focus();
    el("title-input").select();
  } catch (e) {
    showFailure(e.message);
  }
}
document.querySelectorAll("[data-new-note]").forEach((btn) => btn.addEventListener("click", newNote));

let writerSource = null;
function renderWriter(markdown) {
  const source = { blocks: [], snap: {} };
  let html;
  try {
    html = mdToHtml(markdown, source);
  } catch (e) {
    return false;
  }
  const editor = el("wysiwyg-editor");
  editor.innerHTML = html;
  source.shapes = {};
  editor.querySelectorAll(":scope > [data-src]").forEach((n) => {
    const k = n.getAttribute("data-src");
    source.snap[k] = n.outerHTML;
    const parts = k !== "fn" && source.blocks[k].parts;
    if (parts && parts.length > 1) {
      const shape = blockShape(n);
      if (shape.keys.length === parts.length) source.shapes[k] = shape;
    }
  });
  writerSource = source;
  ensureTrailingParagraphAfterCodeBlock();
  rememberBlocks(Array.from(editor.childNodes, (n) => (n.nodeType === 1 && n.hasAttribute("data-src") ? source.snap[n.getAttribute("data-src")] : nodesHtml([n]))));
  return true;
}

function showMode() {
  ["wysiwyg", "raw"].forEach((name) => {
    el("mode-" + name).classList.toggle("active", mode === name);
    el("mode-" + name).setAttribute("aria-pressed", String(mode === name));
  });
  el("wysiwyg-editor").hidden = mode !== "wysiwyg";
  el("format-bar").hidden = mode !== "wysiwyg";
  el("raw-textarea").hidden = mode !== "raw";
}

const WRITER_FAILED = "This note cannot be shown in the Writer. It is open as Markdown.";

async function openNote(title) {
  await flushPendingSave();
  if (savePending && !leaveWarned) {
    leaveWarned = true;
    showFailure("This note is not saved. Opening another note now discards the changes.");
    return false;
  }
  const edits = editGen;
  const note = await apiJson(`/notes/${encodeURIComponent(title)}`);
  if (edits !== editGen) {
    await flushPendingSave();
    if (savePending) return false;
  }
  clearTimeout(saveTimer);
  savePending = false;
  leaveWarned = false;
  saveTries = 0;
  noteGen++;
  bodyDirty = false;
  loadedContent = note.content;
  currentTitle = note.title;
  refusedTitle = null;
  showTitleProblem(null);
  originalTitle = note.title;

  el("empty-state").hidden = true;
  el("editor").hidden = false;
  el("title-input").value = note.title;
  el("raw-textarea").value = note.content;
  writerLeftAs = null;
  undoStates = [];
  pendingTyping = null;
  if (mode === "wysiwyg" && !renderWriter(note.content)) {
    mode = "raw";
    showMode();
    showFailure(WRITER_FAILED);
  }
  if (mode === "wysiwyg") resetUndo();
  el("save-indicator").textContent = "";
  resetDeleteButton();

  allNotes = await apiJson("/notes");
  renderNoteList(allNotes);
  return true;
}

async function uploadFile(file) {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch("/api/files", { method: "POST", body: form });
  if (res.status === 401) {
    showLogin();
    throw new Error("not logged in");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: "upload failed" }));
    throw new Error(body.error || "upload failed");
  }
  return res.json();
}

function currentMarkdown() {
  if (!bodyDirty) return loadedContent;
  if (mode === "wysiwyg") return writerMarkdown();
  return el("raw-textarea").value;
}

function writerMarkdown(positions) {
  return htmlToMd(el("wysiwyg-editor"), writerSource, positions);
}

function nextFootnoteNumber() {
  const md = currentMarkdown();
  let max = 0;
  const re = /\[\^(\d+)\]/g;
  let m;
  while ((m = re.exec(md))) max = Math.max(max, parseInt(m[1], 10));
  return max + 1;
}

function wrapSelectionInline(tagName) {
  const s = window.getSelection();
  if (!s.rangeCount) return;
  const r = s.getRangeAt(0);
  const elNode = document.createElement(tagName);
  if (r.collapsed) {
    elNode.appendChild(document.createTextNode("\u200B"));
    r.insertNode(elNode);
    const nr = document.createRange();
    nr.setStart(elNode.firstChild, 1);
    nr.collapse(true);
    s.removeAllRanges();
    s.addRange(nr);
  } else {
    const contents = r.extractContents();
    elNode.appendChild(contents);
    r.insertNode(elNode);
    const nr2 = document.createRange();
    nr2.setStartAfter(elNode);
    nr2.collapse(true);
    s.removeAllRanges();
    s.addRange(nr2);
  }
}

function insertChecklistItem(labelText) {
  const s = window.getSelection();
  if (!s.rangeCount) return;
  const r = s.getRangeAt(0);
  const ul = document.createElement("ul");
  ul.className = "task-list";
  const li = document.createElement("li");
  const label = document.createElement("label");
  const cb = document.createElement("input");
  cb.type = "checkbox";
  label.appendChild(cb);
  const textNode = document.createTextNode(" " + (labelText || ""));
  label.appendChild(textNode);
  li.appendChild(label);
  ul.appendChild(li);
  r.deleteContents();
  const editor = el("wysiwyg-editor");
  let host = r.startContainer;
  while (host && host.parentNode !== editor) host = host.parentNode;
  if (host && host.nodeName === "P") {
    const empty = isBlankText(host) && !host.querySelector("img");
    if (!empty && !labelText) {
      keepingSelection(() => {
        label.append(...host.childNodes);
        host.replaceWith(ul);
        return label;
      });
      return;
    }
    if (empty) host.replaceWith(ul);
    else host.after(ul);
  } else {
    r.insertNode(ul);
  }
  const nr = document.createRange();
  nr.setStart(textNode, textNode.textContent.length);
  nr.collapse(true);
  s.removeAllRanges();
  s.addRange(nr);
}

function ensureTrailingParagraphAfterCodeBlock() {
  const editor = el("wysiwyg-editor");
  if (editor.lastElementChild && editor.lastElementChild.tagName === "PRE") {
    editor.appendChild(document.createElement("p"));
  }
}

function markBodyChanged() {
  if (!sidebarPinned) setSidebarOpen(false);
  leaveWarned = false;
  bodyDirty = true;
  editGen++;
  scheduleSave();
}

let quietEdits = 0;
function onEditingInput(e) {
  if (mode === "wysiwyg") {
    if (quietEdits) return;
    tidyEditor(e && e.inputType);
    recordUndo(undoGroupOf(e));
  }
  markBodyChanged();
}

function asOneStep(fn) {
  flushUndo();
  quietEdits++;
  try {
    fn();
  } finally {
    quietEdits--;
  }
  onEditingInput();
}

function shownApartAtOpen(a, b) {
  const ka = a.getAttribute("data-src"), kb = b.getAttribute("data-src");
  if (!writerSource || !/^\d+$/.test(ka) || !/^\d+$/.test(kb) || +kb <= +ka) return false;
  return writerSource.blocks.slice(+ka + 1, +kb).every((blk) => blk.fn);
}

function tidyEditor(inputType) {
  const editor = el("wysiwyg-editor");
  const blocks = takeChangedBlocks().filter((b) => b.nodeType === 1);
  const within = (selector) => blocks.flatMap((b) => (b.matches(selector) ? [b] : []).concat(Array.from(b.querySelectorAll(selector))));
  const spans = within("span");
  const strayBoxes = within('input[type="checkbox"]').filter((box) => {
    const li = box.closest("li");
    return !li || li.querySelector('input[type="checkbox"]') !== box;
  });
  const boxless = inputType === "insertParagraph"
    ? within("ul.task-list > li").filter((li) => !li.querySelector('input[type="checkbox"]')) : [];
  const pairs = blocksMoved ? editor.querySelectorAll(":scope > p + p") : [];
  blocksMoved = false;
  if (spans.length || strayBoxes.length || boxless.length || pairs.length) {
    keepingSelection(() => {
      spans.forEach((span) => span.replaceWith(...span.childNodes));
      strayBoxes.forEach((box) => box.remove());
      boxless.forEach((li) => {
        const box = document.createElement("input");
        box.type = "checkbox";
        (li.querySelector("label") || li).prepend(box, " ");
      });
      let home = null;
      pairs.forEach((p) => {
        const prev = p.previousElementSibling;
        if (!prev || prev.tagName !== "P" || shownApartAtOpen(prev, p)) return;
        home = p.firstChild || home;
        if (prev.lastChild && prev.lastChild.nodeName === "BR") prev.lastChild.remove();
        prev.append(document.createElement("br"), document.createElement("br"), ...p.childNodes);
        p.remove();
      });
      return home;
    });
  }
  ensureTrailingParagraphAfterCodeBlock();
}
el("raw-textarea").addEventListener("input", onEditingInput);
el("title-input").addEventListener("input", () => {
  if (!sidebarPinned) setSidebarOpen(false);
  scheduleSave();
});
el("wysiwyg-editor").addEventListener("input", onEditingInput);
el("wysiwyg-editor").addEventListener("click", (e) => {
  const editor = el("wysiwyg-editor");
  if (e.target !== editor) return;
  const current = window.getSelection();
  if (current && !current.isCollapsed) return;
  const lastBefore = editor.lastElementChild;
  if (lastBefore && e.clientY < lastBefore.getBoundingClientRect().bottom) {
    const style = getComputedStyle(editor);
    const box = editor.getBoundingClientRect();
    const inLeft = box.left + parseFloat(style.paddingLeft) + 1;
    const inRight = box.right - parseFloat(style.paddingRight) - 1;
    const x = Math.min(Math.max(e.clientX, inLeft), inRight);
    let range = null;
    if (document.caretRangeFromPoint) {
      range = document.caretRangeFromPoint(x, e.clientY);
    } else if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(x, e.clientY);
      if (pos) {
        range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
      }
    }
    if (range && editor.contains(range.startContainer)) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      editor.focus();
    }
    return;
  }
  ensureTrailingParagraphAfterCodeBlock();
  const last = editor.lastElementChild;
  if (!last) return;
  const range = document.createRange();
  range.selectNodeContents(last);
  range.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  editor.focus();
});
const INLINE_MARKS = new Set(Array.from(LOOSE_TAGS).filter((tag) => tag !== "BR" && tag !== "IMG"));
function inlineEdge(range) {
  const editor = el("wysiwyg-editor");
  let outer = null;
  for (let n = range.startContainer; n && n !== editor; n = n.parentNode) if (INLINE_MARKS.has(n.nodeName)) outer = n;
  if (!outer) return null;
  const after = document.createRange();
  after.setStart(range.endContainer, range.endOffset);
  after.setEnd(outer, outer.childNodes.length);
  const before = document.createRange();
  before.setStart(outer, 0);
  before.setEnd(range.startContainer, range.startOffset);
  const blank = (r) => stripFillers(r.toString()) === "";
  return { node: outer, atEnd: blank(after), atStart: blank(before) };
}

const isBlankText = (node) => stripFillers(node.textContent).trim() === "";

function caretAtStartOf(block, range) {
  const r = document.createRange();
  r.setStart(block, 0);
  r.setEnd(range.startContainer, range.startOffset);
  const part = r.cloneContents();
  return isBlankText(part) && !part.querySelector("br, img");
}

function placeCaret(node, atEnd) {
  const r = document.createRange();
  r.selectNodeContents(node);
  r.collapse(!atEnd);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

function leaveLineBlock(sel, lineBlock) {
  const r = sel.getRangeAt(0);
  r.deleteContents();
  if (caretAtStartOf(lineBlock, r) && !isBlankText(lineBlock)) {
    const above = document.createElement("p");
    above.appendChild(document.createElement("br"));
    lineBlock.before(above);
    return;
  }
  const tail = document.createRange();
  tail.selectNodeContents(lineBlock);
  tail.setStart(r.endContainer, r.endOffset);
  const para = document.createElement("p");
  para.appendChild(tail.extractContents());
  para.querySelectorAll(":scope > p").forEach((inner) => inner.replaceWith(...inner.childNodes));
  if (isBlankText(para) && !para.querySelector("img")) para.replaceChildren(document.createElement("br"));
  lineBlock.after(para);
  placeCaret(para, false);
}

function enterInCode(sel, preEl) {
  const r0 = sel.getRangeAt(0);
  const beforeRange = document.createRange();
  beforeRange.selectNodeContents(preEl);
  beforeRange.setEnd(r0.startContainer, r0.startOffset);
  const textBefore = stripFillers(beforeRange.toString());
  const afterRange = document.createRange();
  afterRange.selectNodeContents(preEl);
  afterRange.setStart(r0.endContainer, r0.endOffset);
  if (stripFillers(afterRange.toString()) === "" && textBefore !== "" && textBefore.endsWith("\n")) {
    const codeChild = preEl.querySelector(":scope > code");
    const trimmedText = stripFillers(preEl.textContent).replace(/\n$/, "");
    (codeChild || preEl).textContent = trimmedText;
    if (codeChild) Array.from(preEl.childNodes).forEach((n) => { if (n !== codeChild) n.remove(); });
    placeCaret(paragraphBelow(preEl), false);
    return;
  }
  const r = sel.getRangeAt(0);
  r.deleteContents();
  const nl = document.createTextNode("\n");
  r.insertNode(nl);
  if (!nl.nextSibling || (nl.nextSibling.nodeType === 3 && nl.nextSibling.textContent === "")) nl.textContent = "\n\u200B";
  r.setStart(nl, nl.textContent.length);
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
}

function insertLineBreak(sel) {
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const br = document.createElement("br");
  const edge = inlineEdge(range);
  if (edge && edge.atEnd) edge.node.after(br);
  else if (edge && edge.atStart) edge.node.before(br);
  else range.insertNode(br);
  if (br.previousSibling && br.previousSibling.nodeType === 3 && br.previousSibling.textContent === "") br.previousSibling.remove();
  const next = br.nextSibling;
  const nextIsEmpty = next && next.nodeType === 3 && next.textContent === "";
  if (!next || nextIsEmpty) {
    const filler = nextIsEmpty ? next : document.createTextNode("");
    filler.textContent = "\u200B";
    if (!next) br.after(filler);
    range.setStart(filler, 0);
  } else {
    range.setStartAfter(br);
  }
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

const isPlainParagraph = (n) => !!n && n.nodeName === "P" && n.className === "";

function paragraphBelow(block) {
  if (!isPlainParagraph(block.nextElementSibling)) block.after(document.createElement("p"));
  return block.nextElementSibling;
}

function enterInCell(cell) {
  const table = cell.closest("table");
  const rows = Array.from(table.rows);
  const below = rows[rows.indexOf(cell.parentNode) + 1];
  if (below && below.cells[cell.cellIndex]) { placeCaret(below.cells[cell.cellIndex], true); return false; }
  const made = !isPlainParagraph(table.nextElementSibling);
  placeCaret(paragraphBelow(table), false);
  return made;
}

const isCell = (n) => n.nodeName === "TD" || n.nodeName === "TH";
const isItem = (n) => n.nodeName === "LI";

function handleEnter(e) {
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  const editor = el("wysiwyg-editor");
  const at = sel.getRangeAt(0).startContainer;
  const cell = closestAncestorMatching(at, editor, isCell);
  if (cell) {
    e.preventDefault();
    if (enterInCell(cell)) onEditingInput();
    return;
  }
  if (closestAncestorMatching(at, editor, isItem)) return;
  const lineBlock = closestAncestorMatching(at, editor, (n) => /^(H[1-6]|BLOCKQUOTE)$/.test(n.nodeName));
  const pre = closestAncestorMatching(at, editor, (n) => n.nodeName === "PRE");
  const lineInQuote = (e.shiftKey || e.inputType === "insertLineBreak") && lineBlock && lineBlock.nodeName === "BLOCKQUOTE";
  e.preventDefault();
  if (lineBlock && !lineInQuote) leaveLineBlock(sel, lineBlock);
  else if (pre) enterInCode(sel, pre);
  else insertLineBreak(sel);
  onEditingInput();
}

function handleBackspace(e) {
  const sel = window.getSelection();
  if (!sel.rangeCount || !sel.isCollapsed) return;
  const editor = el("wysiwyg-editor");
  const r = sel.getRangeAt(0);
  const li = closestAncestorMatching(r.startContainer, editor, isItem);
  if (li) {
    if (li.parentNode.parentNode !== editor || li.previousElementSibling || !caretAtStartOf(li, r)) return;
    e.preventDefault();
    flushUndo();
    keepingSelection(() => outdentItem(li));
    onEditingInput();
    return;
  }
  let block = r.startContainer;
  while (block && block.parentNode !== editor) block = block.parentNode;
  if (!block || !/^(H[1-6]|BLOCKQUOTE)$/.test(block.nodeName) || !caretAtStartOf(block, r)) return;
  e.preventDefault();
  flushUndo();
  keepingSelection(() => {
    const p = document.createElement("p");
    Array.from(block.childNodes).forEach((n) => {
      if (n.nodeName !== "P" || block.nodeName !== "BLOCKQUOTE") { p.appendChild(n); return; }
      if (p.firstChild) p.append(document.createElement("br"), document.createElement("br"));
      p.append(...n.childNodes);
    });
    block.replaceWith(p);
    return p;
  });
  onEditingInput();
}

let tabLeaves = false;
function handleTab(e) {
  const sel = window.getSelection();
  if (tabLeaves) { tabLeaves = false; return; }
  if (!sel.rangeCount || e.ctrlKey || e.altKey || e.metaKey) return;
  const editor = el("wysiwyg-editor");
  const at = sel.getRangeAt(0).startContainer;
  const cell = closestAncestorMatching(at, editor, isCell);
  if (cell) {
    const cells = Array.from(cell.closest("table").querySelectorAll("th, td"));
    const to = cells[cells.indexOf(cell) + (e.shiftKey ? -1 : 1)];
    if (!to) return;
    e.preventDefault();
    placeCaret(to, true);
    return;
  }
  const items = selectedItems();
  if (!items.length || (!e.shiftKey && !isItem(items[0].previousElementSibling || document.createElement("p")))) return;
  e.preventDefault();
  shiftListItems(!e.shiftKey);
  onEditingInput();
}

function leaveInlineAtLineEnd(e) {
  const sel = window.getSelection();
  if (e.shiftKey || !sel.rangeCount || !sel.isCollapsed) return;
  const edge = inlineEdge(sel.getRangeAt(0));
  if (!edge || !edge.atEnd) return;
  let next = edge.node.nextSibling;
  if (next && next.nodeName !== "BR" && !(next.nodeType === 3 && isBlankText(next))) return;
  e.preventDefault();
  if (!next || next.nodeType !== 3) edge.node.after(next = document.createTextNode("\u200B"));
  else if (next.textContent === "") next.textContent = "\u200B";
  const r = document.createRange();
  r.setStart(next, next.textContent.length);
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
}

const NAV_KEYS = /^(Arrow|Page|Home$|End$)/;
el("wysiwyg-editor").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { tabLeaves = true; return; }
  if (e.key !== "Tab" && e.key !== "Shift") tabLeaves = false;
  if (e.key === "Enter" || e.key === "Tab" || NAV_KEYS.test(e.key)) flushUndo();
  if (e.key === "Enter") { handleEnter(e); return; }
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const key = e.key.toLowerCase();
    if (key === "z" || key === "y") {
      e.preventDefault();
      stepUndo(key === "y" || e.shiftKey ? 1 : -1);
    }
    if (key === "u") e.preventDefault();
    return;
  }
  if (e.key === "Tab") handleTab(e);
  else if (e.key === "Backspace") handleBackspace(e);
  else if (e.key === "ArrowRight") leaveInlineAtLineEnd(e);
});
el("wysiwyg-editor").addEventListener("mousedown", () => {
  tabLeaves = false;
  flushUndo();
});
el("wysiwyg-editor").addEventListener("beforeinput", (e) => {
  if (pendingTyping && (undoGroupOf(e) !== pendingTyping.group || /^\s/.test(e.data || ""))) flushUndo();
  if (e.inputType === "insertParagraph" || e.inputType === "insertLineBreak") handleEnter(e);
  else if (e.inputType === "historyUndo" || e.inputType === "historyRedo") {
    e.preventDefault();
    stepUndo(e.inputType === "historyUndo" ? -1 : 1);
  }
});
el("wysiwyg-editor").addEventListener("paste", (e) => {
  e.preventDefault();
  flushUndo();
  const text = (e.clipboardData || window.clipboardData).getData("text/plain");
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const oneLineHome = closestAncestorMatching(range.startContainer, el("wysiwyg-editor"), (n) => /^(H[1-6]|LI|TD|TH)$/.test(n.nodeName));
  const normal = text.replace(/\r\n?/g, "\n");
  const lines = oneLineHome ? [normal.replace(LINE_JOIN, " ")] : normal.split("\n");
  lines.forEach((line, i) => {
    if (i > 0) {
      const br = document.createElement("br");
      range.insertNode(br);
      range.setStartAfter(br);
    }
    if (line) {
      const textNode = document.createTextNode(line);
      range.insertNode(textNode);
      range.setStartAfter(textNode);
    }
  });
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  onEditingInput();
});
el("wysiwyg-editor").addEventListener("drop", (e) => {
  e.preventDefault();
});
el("wysiwyg-editor").addEventListener("change", (e) => {
  if (!e.target || e.target.type !== "checkbox") return;
  flushUndo();
  e.target.toggleAttribute("checked", e.target.checked);
  onEditingInput();
});

const ICONS = {
  pin: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2H10L9.5 6.25L12 8.75V9.75H4V8.75L6.5 6.25Z"/><path d="M8 9.75L8 14.25"/></svg>',
  plus: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.7" stroke-linecap="round"><path d="M8 3.25V12.75"/><path d="M3.25 8H12.75"/></svg>',
  more: '<svg aria-hidden="true" viewBox="0 0 16 16"><circle cx="3.5" cy="8" r="1.2" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1.2" fill="currentColor" stroke="none"/></svg>',
  bold: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.25 3.25L5.25 12.75"/><path d="M5.25 3.25H8.75A2.375 2.375 0 0 1 8.75 8H5.25"/><path d="M5.25 8H9.25A2.375 2.375 0 0 1 9.25 12.75H5.25"/></svg>',
  italic: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 12.75L9.5 3.25"/><path d="M8 3.25L12.25 3.25"/><path d="M3.75 12.75L8 12.75"/></svg>',
  strike: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.75 5.1A2.9 2.9 0 0 0 8.9 3.1H7.3A2.4 2.4 0 0 0 5.7 7.3"/><path d="M2.5 8L13.5 8"/><path d="M4.9 10.9A2.9 2.9 0 0 0 7.75 12.9H8.6A2.4 2.4 0 0 0 10.6 9.6"/></svg>',
  code: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.75 4.75L2.5 8L5.75 11.25"/><path d="M10.25 4.75L13.5 8L10.25 11.25"/></svg>',
  ul: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="3" cy="4.25" r="1.15" fill="currentColor" stroke="none"/><circle cx="3" cy="8" r="1.15" fill="currentColor" stroke="none"/><circle cx="3" cy="11.75" r="1.15" fill="currentColor" stroke="none"/><path d="M6.5 4.25L13.5 4.25"/><path d="M6.5 8L13.5 8"/><path d="M6.5 11.75L13.5 11.75"/></svg>',
  ol: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.9 3L2.7 2.5" stroke-width="1.15"/><path d="M2.7 2.5L2.7 4.9" stroke-width="1.15"/><path d="M1.85 4.9L3.6 4.9" stroke-width="1.15"/><path d="M1.8 7.0A1.15 1.15 0 0 1 3.95 7.6C3.95 8.5 1.8 9.0 1.8 9.4H4.05" stroke-width="1.15"/><path d="M1.85 11.4A1.1 1.1 0 1 1 2.8 12.95H2.5" stroke-width="1.15"/><path d="M2.5 12.95H2.8A1.1 1.1 0 1 1 1.85 14.5" stroke-width="1.15"/><path d="M6.5 3.7L13.75 3.7"/><path d="M6.5 8.1L13.75 8.1"/><path d="M6.5 12.5L13.75 12.5"/></svg>',
  checklist: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.9" y="2.75" width="4.3" height="4.3" rx="1.3"/><path d="M3.1 4.95L3.9 5.75L5.1 4.25" stroke-width="1.15"/><rect x="1.9" y="8.95" width="4.3" height="4.3" rx="1.3"/><path d="M3.1 11.15L3.9 11.95L5.1 10.45" stroke-width="1.15"/><path d="M8.4 4.9L14 4.9"/><path d="M8.4 11.1L14 11.1"/></svg>',
  indent: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.25L13.5 3.25"/><path d="M6.75 6.4L13.5 6.4"/><path d="M6.75 9.6L13.5 9.6"/><path d="M2.5 12.75L13.5 12.75"/><path d="M2.5 6.4L4.5 8L2.5 9.6"/></svg>',
  outdent: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.25L13.5 3.25"/><path d="M6.75 6.4L13.5 6.4"/><path d="M6.75 9.6L13.5 9.6"/><path d="M2.5 12.75L13.5 12.75"/><path d="M4.5 6.4L2.5 8L4.5 9.6"/></svg>',
  quote: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.1 3.75L3.1 12.25"/><path d="M6.75 5.25L13.25 5.25"/><path d="M6.75 8L13.25 8"/><path d="M6.75 10.75L13.25 10.75"/></svg>',
  codeblock: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.75" y="3.25" width="12.5" height="9.5" rx="2"/><path d="M6.1 6.6L4.5 8L6.1 9.4"/><path d="M9.9 6.6L11.5 8L9.9 9.4"/></svg>',
  hr: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.9L11 3.9" opacity=".35"/><path d="M2 8L14 8"/><path d="M2.5 12.1L9.5 12.1" opacity=".35"/></svg>',
  footnote: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 5.6L10.4 5.6"/><circle cx="12.4" cy="4.3" r="1.05" fill="currentColor" stroke="none"/><path d="M2.5 9L13.5 9"/><path d="M2.5 12.2L9.75 12.2"/></svg>',
  link: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.9 9.1A2.75 2.75 0 0 0 10.8 9.1L13.1 6.8A2.75 2.75 0 0 0 9.2 2.9L8.1 4"/><path d="M9.1 6.9A2.75 2.75 0 0 0 5.2 6.9L2.9 9.2A2.75 2.75 0 0 0 6.8 13.1L7.9 12"/></svg>',
  image: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="M1.75 11L5.5 7.5L9.5 11.25M8 9.75L10 8L14.25 11.5"/><circle cx="10.5" cy="5.75" r="1.1"/></svg>',
  upload: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 10.75V2.75"/><path d="M5.25 5.5L8 2.75L10.75 5.5"/><path d="M2.75 10.75V12.5A1.5 1.5 0 0 0 4.25 14H11.75A1.5 1.5 0 0 0 13.25 12.5V10.75"/></svg>',
  attach: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 7.5L7.25 12.25A3 3 0 0 1 3 8L8.5 2.5A2 2 0 0 1 11.25 5.25L5.9 10.6A1 1 0 0 1 4.5 9.2L9.5 4.25"/></svg>',
  table: '<svg aria-hidden="true" viewBox="0 0 16 16" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="1.75" y="3.25" width="12.5" height="9.5" rx="2"/><path d="M1.75 6.4L14.25 6.4"/><path d="M6 3.25L6 12.75"/><path d="M10 3.25L10 12.75"/></svg>',
};

document.querySelectorAll("[data-icon]").forEach((node) => node.insertAdjacentHTML("afterbegin", ICONS[node.dataset.icon]));

const LABELS = {
  bold: "Bold", italic: "Italic", strike: "Strikethrough", code: "Inline code",
  ul: "Bullet list", ol: "Numbered list", checklist: "Checkbox list",
  indent: "Indent", outdent: "Outdent",
  quote: "Quote", codeblock: "Code block", hr: "Dividing line", footnote: "Footnote",
  link: "Link", image: "Image from a link", upload: "Upload image", attach: "Attach file", table: "Table",
};

const BAR = ["bold", "italic", "ul", "ol", "checklist", "link"];
const BAR_WIDE_ONLY = ["ol", "link"];
const UPLOAD_COMMANDS = ["upload", "attach"];
const MORE = ["strike", "code", "quote", "codeblock", "outdent", "indent", "table", "image", "upload", "attach", "hr", "footnote"];

function choiceSelect(id, name, labels, valueOf) {
  const select = document.createElement("select");
  select.id = id;
  select.setAttribute("aria-label", name);
  labels.forEach((label, i) => {
    const opt = document.createElement("option");
    opt.value = i === 0 ? "" : valueOf(label, i);
    opt.textContent = label;
    if (i === 0) { opt.disabled = true; opt.selected = true; }
    select.appendChild(opt);
  });
  return select;
}

function hiddenFileInput(id, accept) {
  const input = document.createElement("input");
  input.type = "file";
  input.id = id;
  if (accept) input.accept = accept;
  input.hidden = true;
  return input;
}

function buildFormatBar() {
  const bar = el("format-bar");
  bar.innerHTML = "";
  const sep = () => {
    const s = document.createElement("span");
    s.className = "sep";
    return s;
  };

  bar.appendChild(choiceSelect("heading-select", "Text style",
    ["Text style", "Paragraph", "Heading 1", "Heading 2", "Heading 3", "Heading 4", "Heading 5", "Heading 6"],
    (label, i) => (i === 1 ? "P" : "H" + (i - 1))));
  bar.appendChild(sep());

  BAR.forEach((cmd) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.cmd = cmd;
    btn.setAttribute("aria-label", LABELS[cmd]);
    btn.innerHTML = ICONS[cmd];
    if (BAR_WIDE_ONLY.includes(cmd)) btn.className = "wide-only";
    bar.appendChild(btn);
  });
  bar.appendChild(sep());

  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "more-btn";
  moreBtn.setAttribute("aria-expanded", "false");
  moreBtn.innerHTML = ICONS.more + "<span>More</span>";
  bar.appendChild(moreBtn);

  const panel = document.createElement("div");
  panel.className = "menu more-panel";
  panel.hidden = true;
  const panelItem = (cmd, extraClass) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.cmd = cmd;
    btn.className = "menu-item" + (extraClass ? " " + extraClass : "");
    if (UPLOAD_COMMANDS.includes(cmd)) btn.dataset.demoHide = "";
    btn.innerHTML = ICONS[cmd] + "<span></span>";
    btn.lastChild.textContent = LABELS[cmd];
    panel.appendChild(btn);
  };
  BAR_WIDE_ONLY.forEach((cmd) => panelItem(cmd, "narrow-only"));
  MORE.forEach((cmd) => panelItem(cmd));
  panel.appendChild(choiceSelect("alert-select", "Callout",
    ["Callout", "Note", "Tip", "Important", "Warning", "Caution"],
    (label) => label.toUpperCase()));
  bar.appendChild(panel);
  wireMenu(moreBtn, panel, false);

  bar.appendChild(hiddenFileInput("image-upload-input", "image/*"));
  bar.appendChild(hiddenFileInput("attach-file-input", ""));
}
buildFormatBar();

function closestAncestorMatching(node, boundary, predicate) {
  while (node && node !== boundary && !predicate(node)) node = node.parentNode;
  return node === boundary ? null : node;
}

const BLOCK_COMMANDS = new Set(["quote", "ul", "ol", "hr", "checklist"]);

function keepingSelection(fn) {
  const editor = el("wysiwyg-editor");
  const sel = window.getSelection();
  const r0 = sel.rangeCount ? sel.getRangeAt(0) : null;
  const at = r0 && [r0.startContainer, r0.startOffset, r0.endContainer, r0.endOffset];
  const fallback = fn();
  const r = document.createRange();
  if (at && at[0] !== editor && editor.contains(at[0]) && editor.contains(at[2])
      && at[1] <= (at[0].nodeType === 3 ? at[0].length : at[0].childNodes.length)
      && at[3] <= (at[2].nodeType === 3 ? at[2].length : at[2].childNodes.length)) {
    r.setStart(at[0], at[1]);
    r.setEnd(at[2], at[3]);
  } else if (fallback && editor.contains(fallback)) {
    if (fallback.nodeType === 1 && fallback.nodeName !== "BR") r.selectNodeContents(fallback);
    else r.setStartBefore(fallback);
    r.collapse(true);
  } else {
    return;
  }
  sel.removeAllRanges();
  sel.addRange(r);
}

function isolateLines() {
  const editor = el("wysiwyg-editor");
  const sel = window.getSelection();
  if (!sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  let block = range.startContainer;
  while (block && block.parentNode !== editor) block = block.parentNode;
  if (!block || block.nodeName !== "P") return null;
  const startR = range.cloneRange(); startR.collapse(true);
  const endR = range.cloneRange(); endR.collapse(false);
  const kids = Array.from(block.childNodes);
  const isFiller = (n) => n.nodeType === 3 && stripFillers(n.textContent) === "";
  let first = 0, last = kids.length - 1;
  for (let i = 0; i < kids.length; i++) {
    if (kids[i].nodeName !== "BR") continue;
    if (startR.comparePoint(block, i) < 0) first = i + 1;
    else if (endR.comparePoint(block, i) >= 0) { last = i - 1; break; }
  }
  const take = (from, to) => kids.slice(from, to + 1).filter((n) => !isFiller(n));
  const before = take(0, first - 1), line = take(first, last), after = take(last + 1, kids.length - 1);
  if (!before.length && !after.length) return null;
  const para = (nodes) => {
    const made = document.createElement("p");
    nodes.forEach((n) => made.appendChild(n));
    return made;
  };
  const ctx = { above: null, below: null };
  keepingSelection(() => {
    const parts = [];
    if (before.length) parts.push(ctx.above = para(before));
    const linePara = para(line.length ? line : [document.createElement("br")]);
    parts.push(linePara);
    if (after.length) parts.push(ctx.below = para(after));
    block.replaceWith(...parts);
    return linePara;
  });
  return ctx;
}

function rejoinLines(ctx) {
  if (!ctx) return;
  const editor = el("wysiwyg-editor");
  const edgeBrs = (p, fromEnd) => {
    const run = [];
    let n = fromEnd ? p.lastChild : p.firstChild;
    while (n && n.nodeName === "BR") { run.push(n); n = fromEnd ? n.previousSibling : n.nextSibling; }
    return run;
  };
  const join = (a, b) => { while (b.firstChild) a.appendChild(b.firstChild); b.remove(); };
  keepingSelection(() => {
    const above = ctx.above, below = ctx.below;
    if (above && above.parentNode === editor) {
      const next = above.nextElementSibling;
      if (next && next.tagName === "P") join(above, next);
      else if (above.textContent !== "") {
        const run = edgeBrs(above, true);
        if (run.length < 3) run.forEach((br) => br.remove());
      }
    }
    if (below && below.parentNode === editor) {
      const prev = below.previousElementSibling;
      if (prev && prev.tagName === "P") join(prev, below);
      else {
        const run = edgeBrs(below, false);
        run.slice(0, run.length < 3 ? run.length : 2).forEach((br) => br.remove());
      }
    }
    return null;
  });
}

function blockCommand(name, value) {
  const editor = el("wysiwyg-editor");
  const sel = window.getSelection();
  const lineOf = (node) => {
    while (node && node.parentNode !== editor && node.nodeName !== "LI") node = node.parentNode;
    return node;
  };
  let chars = null;
  if (sel.rangeCount && sel.isCollapsed) {
    const line = lineOf(sel.anchorNode);
    if (line) {
      const upTo = document.createRange();
      upTo.selectNodeContents(line);
      upTo.setEnd(sel.anchorNode, sel.anchorOffset);
      chars = upTo.toString().length;
    }
  }
  document.execCommand(name, false, value);
  const line = chars === null || !sel.rangeCount ? null : lineOf(sel.anchorNode);
  if (!line) return;
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node && chars > node.length) { chars -= node.length; node = walker.nextNode(); }
  if (!node) return;
  const r = document.createRange();
  r.setStart(node, chars);
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
}

function liftNestedBlocks() {
  const editor = el("wysiwyg-editor");
  const isBlock = (n) => NESTED_BLOCK.test(n.nodeName);
  const hasContent = (n) => !isBlankText(n) || n.querySelector("br, img");
  const misplaced = (host) => Array.from(host.childNodes).some((n) =>
    host.tagName === "BLOCKQUOTE" ? /^(UL|OL)$/.test(n.nodeName) : isBlock(n));
  keepingSelection(() => {
    Array.from(editor.children).forEach((host) => {
      if (!/^(P|H[1-6]|BLOCKQUOTE)$/.test(host.tagName) || !misplaced(host)) return;
      const out = [];
      let loose = null;
      Array.from(host.childNodes).forEach((n) => {
        if (isBlock(n)) { loose = null; out.push(n); return; }
        if (!loose) { loose = document.createElement(host.tagName); out.push(loose); }
        loose.appendChild(n);
      });
      host.replaceWith(...out.filter((n) => n.tagName !== host.tagName || hasContent(n)));
    });
    return null;
  });
}

function insertBlock(block) {
  const editor = el("wysiwyg-editor");
  const sel = window.getSelection();
  let host = sel.rangeCount ? sel.getRangeAt(0).startContainer : null;
  while (host && host !== editor && host.parentNode !== editor) host = host.parentNode;
  if (!host || host === editor) editor.appendChild(block);
  else if (host.nodeName === "P" && isBlankText(host) && !host.querySelector("img")) host.replaceWith(block);
  else host.after(block);
  if (!block.nextElementSibling) block.after(document.createElement("p"));
  const into = document.createRange();
  into.selectNodeContents(block.querySelector("td, p:not(.md-alert-title)") || block);
  sel.removeAllRanges();
  sel.addRange(into);
}

function textWithBreaks(node) {
  let out = "";
  node.childNodes.forEach((c) => {
    if (c.nodeType === 3) out += c.textContent;
    else if (c.nodeType === 1) out += c.tagName === "BR" ? "\n" : textWithBreaks(c);
  });
  return out;
}

function codeBlockTarget(block, range) {
  const target = document.createRange();
  if (stripFillers(textWithBreaks(block)) === "") {
    target.selectNode(block);
    return target;
  }
  target.selectNodeContents(block);
  const brs = Array.from(block.querySelectorAll("br"));
  const posOf = (br) => Array.prototype.indexOf.call(br.parentNode.childNodes, br);
  for (const br of brs) {
    if (range.comparePoint(br.parentNode, posOf(br)) === -1) target.setStartAfter(br);
    else break;
  }
  for (const br of brs) {
    if (range.comparePoint(br.parentNode, posOf(br)) === 1) { target.setEndBefore(br); break; }
  }
  return target;
}

function dropLoneBlankLineAbove(pre) {
  const prev = pre.previousElementSibling;
  if (!prev) return;
  const trailing = [];
  for (let scan = prev.lastChild; scan; scan = scan.previousSibling) {
    if (scan.nodeType === 3 && stripFillers(scan.textContent) === "") continue;
    if (scan.nodeName !== "BR") break;
    trailing.push(scan);
  }
  if (trailing.length === 2) trailing.forEach((br) => br.remove());
}

function codeBlockCommand(selectedText) {
  const editor = el("wysiwyg-editor");
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  const block = closestAncestorMatching(range.startContainer, editor, (n) => n.nodeType === 1 && /^(P|DIV|H[1-6]|BLOCKQUOTE|LI|PRE)$/.test(n.tagName));
  if (block && block.tagName === "PRE") return;
  const target = block ? codeBlockTarget(block, range) : null;
  const codeText = stripFillers(target ? textWithBreaks(target.cloneContents()) : selectedText || "");
  if (target) {
    sel.removeAllRanges();
    sel.addRange(target);
  }
  document.execCommand("insertHTML", false, "<pre><code>" + escapeHtml(codeText) + "</code></pre>");
  const pre = closestAncestorMatching(sel.rangeCount ? sel.getRangeAt(0).startContainer : null, editor, (n) => n.tagName === "PRE");
  if (pre) {
    dropLoneBlankLineAbove(pre);
    placeCaret(pre.querySelector("code") || pre, true);
  }
  ensureTrailingParagraphAfterCodeBlock();
}

function footnoteCommand() {
  const editor = el("wysiwyg-editor");
  const sel = window.getSelection();
  const n = nextFootnoteNumber();
  const sup = document.createElement("sup");
  sup.className = "footnote-ref";
  sup.setAttribute("data-fn", String(n));
  sup.textContent = String(n);
  if (sel.rangeCount) {
    const r = sel.getRangeAt(0);
    r.deleteContents();
    r.insertNode(sup);
    const filler = document.createTextNode("\u200B");
    sup.after(filler);
    const after = document.createRange();
    after.setStart(filler, 1);
    after.collapse(true);
    sel.removeAllRanges();
    sel.addRange(after);
  } else {
    editor.appendChild(sup);
  }
  const fnP = document.createElement("p");
  fnP.textContent = "[^" + n + "]: ";
  editor.appendChild(fnP);
}

function boldCommand() {
  const editor = el("wysiwyg-editor");
  const sel = window.getSelection();
  const heading = sel.rangeCount ? closestAncestorMatching(sel.anchorNode, editor, (n) => /^H[1-6]$/.test(n.nodeName)) : null;
  if (!heading) { document.execCommand("bold"); return; }
  const strong = closestAncestorMatching(sel.anchorNode, heading, (n) => n.nodeName === "STRONG" || n.nodeName === "B");
  if (strong) keepingSelection(() => { strong.replaceWith(...strong.childNodes); return null; });
  else wrapSelectionInline("strong");
}

function selectedItems() {
  const editor = el("wysiwyg-editor");
  const sel = window.getSelection();
  if (!sel.rangeCount) return [];
  const r = sel.getRangeAt(0);
  const first = closestAncestorMatching(r.startContainer, editor, isItem);
  if (!first) return [];
  const last = closestAncestorMatching(r.endContainer, editor, isItem);
  const items = [first];
  if (last && last !== first && last.parentNode === first.parentNode) {
    for (let n = first.nextElementSibling; n; n = n.nextElementSibling) {
      if (isItem(n)) items.push(n);
      if (n === last) break;
    }
  }
  return items;
}

function childListOf(li) {
  const last = li.lastElementChild;
  return last && /^(UL|OL)$/.test(last.nodeName) ? last : null;
}

function listLike(list) {
  const made = document.createElement(list.nodeName);
  if (list.classList.contains("task-list")) made.className = "task-list";
  return made;
}

function indentItem(li) {
  const prev = li.previousElementSibling;
  if (!prev || !isItem(prev)) return li;
  let sub = childListOf(prev);
  if (!sub) prev.appendChild(sub = listLike(li.parentNode));
  sub.appendChild(li);
  return li;
}

function itemToParagraph(li) {
  const p = document.createElement("p");
  Array.from(li.childNodes).forEach((n) => {
    if (/^(UL|OL)$/.test(n.nodeName)) return;
    if (n.nodeName === "LABEL") p.append(...n.childNodes);
    else p.appendChild(n);
  });
  p.querySelectorAll('input[type="checkbox"]').forEach((box) => box.remove());
  if (!p.firstChild) p.appendChild(document.createElement("br"));
  return p;
}

function outdentItem(li) {
  const list = li.parentNode;
  const rest = [];
  for (let n = li.nextSibling; n; n = n.nextSibling) rest.push(n);
  if (isItem(list.parentNode)) {
    if (rest.length) {
      let sub = childListOf(li);
      if (!sub) li.appendChild(sub = listLike(list));
      sub.append(...rest);
    }
    list.parentNode.after(li);
    if (!list.querySelector("li")) list.remove();
    return li;
  }
  if (list.parentNode !== el("wysiwyg-editor")) return li;
  const p = itemToParagraph(li);
  const nested = Array.from(li.children).filter((n) => /^(UL|OL)$/.test(n.nodeName));
  const tail = listLike(list);
  tail.append(...rest);
  li.remove();
  list.after(p, ...nested);
  if (tail.querySelector("li")) (nested.length ? nested[nested.length - 1] : p).after(tail);
  if (!list.querySelector("li")) list.remove();
  return p;
}

function shiftListItems(deeper) {
  const items = selectedItems();
  if (!items.length) return;
  keepingSelection(() => {
    let home = null;
    (deeper ? items : items.slice().reverse()).forEach((li) => { home = (deeper ? indentItem : outdentItem)(li); });
    return home;
  });
}

function plainCommand(cmd, selectedText) {
  const lines = BLOCK_COMMANDS.has(cmd) ? isolateLines() : null;
  if (cmd === "bold") boldCommand();
  else if (cmd === "italic") document.execCommand("italic");
  else if (cmd === "strike") document.execCommand("strikeThrough");
  else if (cmd === "quote") blockCommand("formatBlock", "BLOCKQUOTE");
  else if (cmd === "codeblock") codeBlockCommand(selectedText);
  else if (cmd === "ul") blockCommand("insertUnorderedList");
  else if (cmd === "ol") blockCommand("insertOrderedList");
  else if (cmd === "indent" || cmd === "outdent") shiftListItems(cmd === "indent");
  else if (cmd === "hr") document.execCommand("insertHorizontalRule");
  else if (cmd === "footnote") footnoteCommand();
  else if (cmd === "checklist") insertChecklistItem(selectedText);
  else if (cmd === "code") wrapSelectionInline("code");
  if (BLOCK_COMMANDS.has(cmd)) { liftNestedBlocks(); rejoinLines(lines); }
}

const ASKING_COMMANDS = {
  async link(btn, selectedText) {
    const answer = await askFields([{ label: "Link address", value: "https://" }], btn);
    if (!answer || !answer[0]) return null;
    const url = sanitizeUrl(answer[0]);
    return () => {
      if (!selectedText) document.execCommand("insertHTML", false, '<a href="' + escapeHtml(url) + '">' + escapeHtml(url) + "</a>");
      else document.execCommand("createLink", false, url);
    };
  },
  async image(btn) {
    const answer = await askFields([
      { label: "Image address", value: "https://" },
      { label: "Describe the picture", value: "" },
    ], btn);
    if (!answer || !answer[0]) return null;
    return () => document.execCommand("insertHTML", false, '<img src="' + escapeHtml(sanitizeUrl(answer[0])) + '" alt="' + escapeHtml(answer[1] || "") + '">');
  },
  async table(btn) {
    const answer = await askFields([
      { label: "Columns", value: "2", type: "number", min: "1", max: "20" },
      { label: "Rows, not counting the header", value: "2", type: "number", min: "1", max: "50" },
    ], btn);
    if (!answer) return null;
    const cols = Math.min(20, Math.max(1, parseInt(answer[0], 10) || 2));
    const rowsN = Math.min(50, Math.max(1, parseInt(answer[1], 10) || 2));
    const table = document.createElement("table");
    const fill = (row, tag, text) => {
      for (let c = 0; c < cols; c++) row.appendChild(document.createElement(tag)).textContent = text === null ? "\u00A0" : text + (c + 1);
    };
    fill(table.createTHead().insertRow(), "th", "Header ");
    const tbody = table.createTBody();
    for (let r = 0; r < rowsN; r++) fill(tbody.insertRow(), "td", null);
    return () => {
      el("wysiwyg-editor").focus();
      const lines = isolateLines();
      insertBlock(table);
      rejoinLines(lines);
    };
  },
};

el("format-bar").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-cmd]");
  if (!btn) return;
  const cmd = btn.dataset.cmd;
  if (cmd === "upload" || cmd === "attach") {
    el(cmd === "upload" ? "image-upload-input" : "attach-file-input").click();
    return;
  }
  el("wysiwyg-editor").focus();
  const selectedText = String(window.getSelection() || "");
  const ask = ASKING_COMMANDS[cmd];
  const change = ask ? await ask(btn, selectedText) : () => plainCommand(cmd, selectedText);
  if (change) asOneStep(change);
});

function onChoice(select, apply) {
  let browsing = false;
  const commit = () => {
    const value = select.value;
    select.selectedIndex = 0;
    if (value) apply(value);
  };
  select.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); }
    else if (e.key !== "Tab" && e.key !== "Escape") browsing = true;
  });
  select.addEventListener("keyup", () => { browsing = false; });
  select.addEventListener("change", () => { if (!browsing) commit(); });
  select.addEventListener("blur", () => { select.selectedIndex = 0; });
}

onChoice(el("heading-select"), (val) => {
  el("wysiwyg-editor").focus();
  asOneStep(() => {
    const lines = isolateLines();
    blockCommand("formatBlock", val);
    liftNestedBlocks();
    rejoinLines(lines);
  });
});

onChoice(el("alert-select"), (type) => {
  closeMenus();
  el("wysiwyg-editor").focus();
  asOneStep(() => {
    const lines = isolateLines();
    const alert = document.createElement("div");
    alert.className = "md-alert md-alert-" + type.toLowerCase();
    const heading = alert.appendChild(document.createElement("p"));
    heading.className = "md-alert-title";
    heading.contentEditable = "false";
    heading.textContent = type.charAt(0) + type.slice(1).toLowerCase();
    alert.appendChild(document.createElement("p")).textContent = "Add a note here.";
    insertBlock(alert);
    rejoinLines(lines);
  });
});

function insertUploaded(inputId, toHtml) {
  el(inputId).addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const uploaded = await uploadFile(file);
      el("wysiwyg-editor").focus();
      asOneStep(() => document.execCommand("insertHTML", false, toHtml(uploaded, file)));
    } catch (err) {
      showFailure(err.message);
    }
  });
}
insertUploaded("image-upload-input", ({ url }, file) => '<img src="' + escapeHtml(sanitizeUrl(url)) + '" alt="' + escapeHtml(file.name) + '">');
insertUploaded("attach-file-input", ({ filename, url }) => '<a href="' + escapeHtml(sanitizeUrl(url)) + '">' + escapeHtml(filename) + "</a>");

const UNDO_LIMIT = 200;
const UNDO_CHARS = 20000000;
let undoStates = [];
let undoAt = 0;
let undoChars = 0;
let lastCaret = null;

let blockHtml = new WeakMap();
let changedBlocks = new Set();
let blocksMoved = false;
const writerObserver = new window.MutationObserver(forgetChanged);
writerObserver.observe(el("wysiwyg-editor"), { subtree: true, childList: true, characterData: true, attributes: true });

function forgetChanged(records) {
  const editor = el("wysiwyg-editor");
  records.forEach((r) => {
    if (r.target === editor) {
      blocksMoved = true;
      r.addedNodes.forEach((n) => changedBlocks.add(n));
      return;
    }
    let block = r.target;
    while (block && block.parentNode !== editor) block = block.parentNode;
    if (!block) return;
    blockHtml.delete(block);
    changedBlocks.add(block);
  });
}

function takeChangedBlocks() {
  forgetChanged(writerObserver.takeRecords());
  const blocks = Array.from(changedBlocks).filter((b) => b.parentNode === el("wysiwyg-editor"));
  changedBlocks = new Set();
  return blocks;
}

function htmlOfBlock(node) {
  let html = blockHtml.get(node);
  if (html === undefined) {
    html = node.nodeType === 1 ? node.outerHTML : nodesHtml([node]);
    blockHtml.set(node, html);
  }
  return html;
}

function blockList() {
  forgetChanged(writerObserver.takeRecords());
  return Array.from(el("wysiwyg-editor").childNodes, htmlOfBlock);
}

function rememberBlocks(list) {
  const editor = el("wysiwyg-editor");
  forgetChanged(writerObserver.takeRecords());
  changedBlocks = new Set();
  if (editor.childNodes.length === list.length) editor.childNodes.forEach((n, i) => blockHtml.set(n, list[i]));
}

function spotOf(container, offset) {
  const editor = el("wysiwyg-editor");
  if (!container || !editor.contains(container)) return null;
  if (container === editor) return { block: offset, chars: 0 };
  let block = container;
  while (block.parentNode !== editor) block = block.parentNode;
  const index = Array.prototype.indexOf.call(editor.childNodes, block);
  if (block.nodeType === 3) return { block: index, chars: offset };
  const point = document.createRange();
  point.setStart(container, offset);
  let chars = 0;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n === container) return { block: index, chars: chars + (n.nodeType === 3 ? offset : 0) };
    if (point.comparePoint(n, 0) >= 0) break;
    if (n.nodeType === 3) chars += n.length;
    else if (n.nodeName === "BR") chars++;
  }
  return { block: index, chars };
}

function caretSpot() {
  const sel = window.getSelection();
  return sel.rangeCount ? spotOf(sel.getRangeAt(0).startContainer, sel.getRangeAt(0).startOffset) : null;
}

function placeSpot(spot) {
  const editor = el("wysiwyg-editor");
  const block = spot && editor.childNodes[Math.min(spot.block, editor.childNodes.length - 1)];
  if (!block) return;
  const r = document.createRange();
  r.selectNodeContents(block);
  r.collapse(false);
  if (block.nodeType === 3) r.setStart(block, Math.min(spot.chars, block.length));
  let left = spot.chars;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n && left >= 0; n = walker.nextNode()) {
    if (n.nodeType === 3) {
      if (left <= n.length) { r.setStart(n, left); break; }
      left -= n.length;
    } else if (n.nodeName === "BR") {
      if (left === 0) { r.setStartBefore(n); break; }
      left--;
    }
  }
  r.collapse(true);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

document.addEventListener("selectionchange", () => {
  if (mode !== "wysiwyg") return;
  const sel = window.getSelection();
  if (sel.rangeCount && el("wysiwyg-editor").contains(sel.getRangeAt(0).startContainer)) {
    lastCaret = [sel.getRangeAt(0).startContainer, sel.getRangeAt(0).startOffset];
  }
});

function writerState(before, previous) {
  const blocks = blockList();
  const cost = blocks.reduce((n, html, i) => n + (previous && previous.blocks[i] === html ? 0 : html.length), 0);
  return { blocks, cost, source: writerSource, before, after: caretSpot() };
}

const sameBlocks = (a, b) => a.length === b.length && a.every((html, i) => html === b[i]);

function resetUndo() {
  undoStates = [writerState(null, null)];
  undoAt = 0;
  undoChars = undoStates[0].cost;
  pendingTyping = null;
}

const UNDO_GROUPS = [[/^insert(Text|CompositionText)$/, "type"], [/^delete(Content|Word)/, "delete"]];
function undoGroupOf(e) {
  const hit = e && e.inputType && UNDO_GROUPS.find(([re]) => re.test(e.inputType));
  return hit ? hit[1] : null;
}

let pendingTyping = null;
function flushUndo() {
  if (!pendingTyping) return;
  const before = pendingTyping.before;
  pendingTyping = null;
  pushUndo(before);
}

function caretBefore() {
  return lastCaret ? spotOf(lastCaret[0], lastCaret[1]) : null;
}

function recordUndo(group) {
  if (!undoStates.length) { resetUndo(); return; }
  if (group && pendingTyping && pendingTyping.group === group) return;
  flushUndo();
  if (group) pendingTyping = { group, before: caretBefore() };
  else pushUndo(caretBefore());
}

function pushUndo(before) {
  const top = undoStates[undoAt];
  const state = writerState(before, top);
  if (state.source === top.source && sameBlocks(state.blocks, top.blocks)) return;
  undoStates.splice(undoAt + 1).forEach((st) => { undoChars -= st.cost; });
  undoStates.push(state);
  undoChars += state.cost;
  while (undoStates.length > 1 && (undoStates.length > UNDO_LIMIT || undoChars > UNDO_CHARS)) undoChars -= undoStates.shift().cost;
  undoAt = undoStates.length - 1;
}

function stepUndo(by) {
  flushUndo();
  const to = undoAt + by;
  if (to < 0 || to >= undoStates.length) return;
  const spot = by < 0 ? undoStates[undoAt].before : undoStates[to].after;
  undoAt = to;
  const editor = el("wysiwyg-editor");
  editor.innerHTML = undoStates[to].blocks.join("");
  rememberBlocks(undoStates[to].blocks);
  writerSource = undoStates[to].source;
  editor.focus();
  placeSpot(spot);
  markBodyChanged();
}

function undoButton(by) {
  if (mode === "raw") {
    el("raw-textarea").focus();
    document.execCommand(by < 0 ? "undo" : "redo");
  } else {
    stepUndo(by);
  }
}
el("undo-btn").addEventListener("click", () => undoButton(-1));
el("redo-btn").addEventListener("click", () => undoButton(1));

function showSaved(gen) {
  if (saidSavedFor !== gen) {
    saidSavedFor = gen;
    el("save-status").textContent = "Saved";
  }
  const pane = document.querySelector(".editor-pane");
  if (!pane) return;
  pane.classList.remove("just-saved");
  void pane.offsetWidth;
  pane.classList.add("just-saved");
}

function scheduleSave() {
  el("save-indicator").textContent = "";
  el("save-status").textContent = "";
  savePending = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNote, 500);
}

async function flushPendingSave() {
  if (savePending) await saveNote();
  else if (saveInFlight) await saveInFlight;
}

const SAVE_RETRY_MS = 5000;
const SAVE_RETRIES = 5;

function saveNote() {
  clearTimeout(saveTimer);
  const earlier = saveInFlight || Promise.resolve();
  const mine = earlier.then(sendSave).finally(() => {
    if (saveInFlight === mine) saveInFlight = null;
  });
  saveInFlight = mine;
  return mine;
}

let refusedTitle = null;
let renameInFlight = null;

function showTitleProblem(title) {
  const box = el("title-error");
  box.textContent = title ? 'Another note is called "' + title + '". Choose another title.' : "";
  box.hidden = !title;
}

async function putNote(from, body) {
  renameInFlight = body.new_title || null;
  try {
    return await apiJson(`/notes/${encodeURIComponent(from)}`, { method: "PUT", body: JSON.stringify(body) });
  } finally {
    renameInFlight = null;
  }
}

async function sendNote(from, newTitle, content) {
  const body = { content };
  if (newTitle !== from && newTitle !== refusedTitle) body.new_title = newTitle;
  try {
    return await putNote(from, body);
  } catch (e) {
    if (e.status === 409 && body.new_title) {
      refusedTitle = body.new_title;
      showTitleProblem(refusedTitle);
      return putNote(from, { content });
    }
    if (e.status !== 404) throw e;
    return apiJson("/notes", { method: "POST", body: JSON.stringify({ title: newTitle, content }) });
  }
}

async function sendSave() {
  savePending = false;
  if (!originalTitle) return;
  const gen = noteGen, edits = editGen, from = originalTitle;
  const newTitle = el("title-input").value.trim() || from;
  const content = currentMarkdown();

  try {
    const result = await sendNote(from, newTitle, content);
    if (gen !== noteGen) return;
    const renamed = result.title !== from;
    saveTries = 0;
    leaveWarned = false;
    originalTitle = result.title;
    currentTitle = result.title;
    if (edits === editGen) {
      loadedContent = content;
      bodyDirty = false;
    }
    el("save-indicator").textContent = "";
    if (result.title === newTitle) {
      refusedTitle = null;
      showTitleProblem(null);
    }
    showSaved(gen);
    if (renamed) await loadNotes();
  } catch (e) {
    if (gen !== noteGen) return;
    savePending = true;
    saidSavedFor = null;
    el("save-indicator").textContent = "error: " + e.message;
    clearTimeout(saveTimer);
    if (++saveTries < SAVE_RETRIES) saveTimer = setTimeout(saveNote, SAVE_RETRY_MS);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) flushPendingSave();
});
window.addEventListener("pagehide", () => {
  if (!savePending || !originalTitle) return;
  const newTitle = renameInFlight || el("title-input").value.trim() || originalTitle;
  const body = { content: currentMarkdown() };
  if (newTitle !== originalTitle && newTitle !== refusedTitle) body.new_title = newTitle;
  fetch(`/api/notes/${encodeURIComponent(originalTitle)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
  });
});

const DELETE_ICON = el("delete-btn").innerHTML;
let deleteConfirming = false;
let deleteConfirmTimeout = null;

function resetDeleteButton() {
  deleteConfirming = false;
  clearTimeout(deleteConfirmTimeout);
  el("delete-btn").innerHTML = DELETE_ICON;
  el("delete-btn").classList.remove("confirming");
}

document.addEventListener("click", (e) => {
  if (deleteConfirming && !el("delete-btn").contains(e.target)) resetDeleteButton();
});

el("delete-btn").addEventListener("click", async (e) => {
  if (!currentTitle) return;

  if (!deleteConfirming) {
    e.stopPropagation();
    deleteConfirming = true;
    el("delete-btn").querySelector("span").textContent = "Confirm delete";
    el("delete-btn").classList.add("confirming");
    clearTimeout(deleteConfirmTimeout);
    deleteConfirmTimeout = setTimeout(resetDeleteButton, 4000);
    return;
  }

  resetDeleteButton();
  try {
    await apiJson(`/notes/${encodeURIComponent(currentTitle)}`, { method: "DELETE" });
  } catch (err) {
    if (err.status !== 404) { showFailure(err.message); return; }
  }
  clearTimeout(saveTimer);
  savePending = false;
  bodyDirty = false;
  currentTitle = null;
  originalTitle = null;
  el("editor").hidden = true;
  await loadNotes();
});

el("mode-wysiwyg").addEventListener("click", () => switchMode("wysiwyg"));
el("mode-raw").addEventListener("click", () => switchMode("raw"));

let writerLeftAs = null;

function switchMode(next) {
  if (next === mode) return;
  if (next === "raw") toMarkdownView();
  else toWriter();
}

function toMarkdownView() {
  flushUndo();
  const spot = caretSpot();
  const starts = new Map();
  const built = writerMarkdown(starts);
  const markdown = bodyDirty ? built : loadedContent;
  const box = el("raw-textarea");
  box.value = markdown;
  writerLeftAs = { markdown, spot };
  mode = "raw";
  showMode();
  const block = spot && el("wysiwyg-editor").childNodes[spot.block];
  const at = block && starts.has(block) ? Math.min(starts.get(block) + spot.chars, markdown.length) : 0;
  box.focus();
  box.setSelectionRange(at, at);
}

function spotForOffset(text, offset) {
  const editor = el("wysiwyg-editor");
  const line = text.slice(0, offset).split("\n").length - 1;
  const blocks = writerSource ? writerSource.blocks : [];
  const k = blocks.findIndex((b) => !b.fn && b.end > line);
  const node = k < 0 ? null : editor.querySelector(':scope > [data-src="' + k + '"]');
  if (!node) return { block: editor.childNodes.length - 1, chars: Infinity };
  const lineStart = writerSource.lines.slice(0, blocks[k].start).reduce((n, l) => n + l.length + 1, 0);
  return { block: Array.prototype.indexOf.call(editor.childNodes, node), chars: Math.max(0, offset - lineStart) };
}

function toWriter() {
  const box = el("raw-textarea");
  const same = writerLeftAs && box.value === writerLeftAs.markdown;
  if (!same && !renderWriter(currentMarkdown())) {
    showFailure(WRITER_FAILED);
    return;
  }
  mode = "wysiwyg";
  showMode();
  el("wysiwyg-editor").focus();
  placeSpot(same ? writerLeftAs.spot : spotForOffset(box.value, box.selectionStart));
  if (!same) recordUndo(null);
  writerLeftAs = null;
}

function buildChoice(holder, choices, current, choose, asSwatch) {
  choices.forEach(([value, label]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    if (asSwatch) {
      btn.dataset.accent = value;
      btn.setAttribute("aria-label", label);
    } else {
      btn.textContent = label;
    }
    const mark = (on) => {
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    };
    mark(value === current());
    btn.addEventListener("click", () => {
      choose(value);
      Array.from(holder.children).forEach((other) => {
        other.classList.remove("active");
        other.setAttribute("aria-pressed", "false");
      });
      mark(true);
    });
    holder.appendChild(btn);
  });
}
buildChoice(el("theme-choice"), window.NotespiceLook.themes, window.NotespiceLook.theme, window.NotespiceLook.setTheme, false);
buildChoice(el("accent-choice"), window.NotespiceLook.accents, window.NotespiceLook.accent, window.NotespiceLook.setAccent, true);

(async function init() {
  let status;
  try {
    status = await apiJson("/session");
  } catch (err) {
    showLogin();
    return;
  }
  if (status.version) {
    el("version-link").textContent = "v" + status.version;
  }
  sessionInfo = status;
  if (status.logged_in) {
    await enterApp();
    return;
  }
  showLogin();
})();

(function () {
  var node = null, inTimer = null, outTimer = null;

  function hide() {
    clearTimeout(inTimer); clearTimeout(outTimer);
    if (node) { node.remove(); node = null; }
  }

  function show(btn) {
    var text = btn.getAttribute("aria-label") || btn.dataset.label;
    if (!text) return;
    hide();
    node = document.createElement("span");
    node.className = "hover-label";
    node.textContent = text;
    document.body.appendChild(node);
    var b = btn.getBoundingClientRect(), l = node.getBoundingClientRect();
    var x = b.left + b.width / 2 - l.width / 2;
    x = Math.max(6, Math.min(x, window.innerWidth - l.width - 6));
    var y = b.bottom + 6;
    if (y + l.height > window.innerHeight - 6) y = b.top - l.height - 6;
    node.style.left = x + "px";
    node.style.top = y + "px";
    outTimer = setTimeout(hide, 1500);
  }

  function arm(e) {
    var btn = e.target.closest("[aria-label], [data-label]");
    if (!btn || !btn.matches("button, a, [role=button]")) return;
    clearTimeout(inTimer);
    inTimer = setTimeout(function () { show(btn); }, 400);
  }

  document.addEventListener("mouseover", arm);
  document.addEventListener("mouseout", function (e) {
    if (e.target.closest("[aria-label], [data-label]")) hide();
  });
  document.addEventListener("mousedown", hide);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") hide(); });
  window.addEventListener("scroll", hide, true);
  window.addEventListener("blur", hide);
})();

function askFields(fields, anchor) {
  return new Promise((resolve) => {
    const sel = window.getSelection();
    const saved = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;

    const panel = document.createElement("div");
    panel.className = "ask-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", fields[0].label);

    const inputs = fields.map((f) => {
      const wrap = document.createElement("label");
      wrap.className = "ask-field";
      const name = document.createElement("span");
      name.textContent = f.label;
      const input = document.createElement("input");
      input.type = f.type || "text";
      input.value = f.value || "";
      if (f.min) input.min = f.min;
      if (f.max) input.max = f.max;
      wrap.append(name, input);
      panel.appendChild(wrap);
      return input;
    });

    const go = document.createElement("button");
    go.type = "button";
    go.className = "ask-go";
    go.textContent = "Insert";
    panel.appendChild(go);
    document.body.appendChild(panel);

    const b = anchor.getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(b.left, window.innerWidth - p.width - 8)) + "px";
    panel.style.top = (b.bottom + 6 + p.height > window.innerHeight
      ? b.top - p.height - 6 : b.bottom + 6) + "px";

    inputs[0].focus();
    inputs[0].select();

    let done = false;
    function finish(values) {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onOutside, true);
      panel.remove();
      if (values && saved) {
        const s = window.getSelection();
        s.removeAllRanges();
        s.addRange(saved);
      }
      resolve(values);
    }
    function submit() { finish(inputs.map((i) => i.value)); }
    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); finish(null); }
      else if (e.key === "Enter" && panel.contains(e.target)) { e.preventDefault(); submit(); }
    }
    function onOutside(e) { if (!panel.contains(e.target)) finish(null); }

    go.addEventListener("click", submit);
    document.addEventListener("keydown", onKey, true);
    setTimeout(() => document.addEventListener("mousedown", onOutside, true), 0);
  });
}

function showFailure(message) {
  const box = el("app-error");
  if (!box) return;
  box.textContent = message;
  box.hidden = false;
}

function clearFailure() {
  const box = el("app-error");
  if (box) { box.textContent = ""; box.hidden = true; }
}
