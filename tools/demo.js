// The website's live demo: the real app, with the server swapped for a
(function () {
  "use strict";
  var VERSION = "__VERSION__";
  var MAX_NOTES = 50;
  var MAX_CHARS = 200000;
  var MAX_TITLE = 120;
  var DAY = 86400;

  document.documentElement.classList.add("demo");
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register = function () { return Promise.reject(new Error("not in the demo")); };
  }

  var notes = new Map();
  var recent = [];

  function now() { return Math.floor(Date.now() / 1000); }

  function seed(title, age, pinned, lines) {
    notes.set(title, { content: lines.join("\n") + "\n", modified: now() - age, pinned: pinned });
  }
  seed("Welcome", 0, true, [
    "# Welcome to Notespice",
    "",
    "This is the real editor, running in this page. **Type anywhere** to try it.",
    "",
    "- [x] Open a note from the list",
    "- [ ] Tick this box",
    "- [ ] Press *Markdown* at the top to see the file behind the note",
    "",
    "> [!TIP]",
    "> Every note is saved as an ordinary `.md` file. Here they live in this page only, and a reload brings these samples back.",
    "",
    "## Things to try",
    "",
    "1. Select a word and press **B**",
    "2. Open *More* for tables, quotes and code",
    "3. Change the look under *Settings*, bottom left",
  ]);
  seed("Spice rack", DAY, false, [
    "# Planning the spice rack",
    "",
    "A short list for **Saturday**, with the *usual* suspects. Back by `noon`.",
    "",
    "| Spice | Jar | Shelf |",
    "| --- | --- | --- |",
    "| Cumin | Large | Top |",
    "| Paprika | Small | Middle |",
    "| Cinnamon | Large | Top |",
  ]);
  seed("Shopping list", 3 * DAY, false, [
    "- [x] Cinnamon sticks",
    "- [ ] Cardamom pods",
    "- [ ] Star anise",
    "- [ ] Flour",
    "- [ ] Butter",
  ]);
  seed("Recipe ideas", 20 * DAY, false, [
    "## Slow lamb",
    "",
    "With cumin and preserved lemon. Three hours, low oven.",
    "",
    "## Cardamom buns",
    "",
    "Start the dough the night before.[^1]",
    "",
    "[^1]: It needs a cold, slow rise.",
  ]);

  function reply(status, body) {
    return Promise.resolve(new Response(JSON.stringify(body), {
      status: status,
      headers: { "Content-Type": "application/json" },
    }));
  }
  function fail(status, message) { return reply(status, { error: message }); }

  function cleanTitle(raw) {
    var title = String(raw == null ? "" : raw).replace(/[\\/\u0000-\u001f]/g, " ").trim();
    return title.slice(0, MAX_TITLE);
  }

  function listing() {
    var rank = function (title) {
      var at = recent.indexOf(title);
      return at === -1 ? recent.length : at;
    };
    return Array.from(notes, function (entry) {
      return { title: entry[0], modified: entry[1].modified, size: byteSize(entry[1].content), pinned: entry[1].pinned };
    }).sort(function (a, b) {
      return (b.pinned - a.pinned) || (rank(a.title) - rank(b.title)) || (b.modified - a.modified);
    });
  }

  var encoder = new TextEncoder();
  function byteSize(text) { return encoder.encode(text).length; }

  function contentProblem(content) {
    return typeof content !== "string" || content.length > MAX_CHARS ? fail(413, "That note is too long for the demo") : null;
  }

  function write(title, content) {
    var old = notes.get(title);
    notes.set(title, { content: content, modified: now(), pinned: old ? old.pinned : false });
    return reply(200, { title: title });
  }

  function create(body) {
    var title = cleanTitle(body.title);
    if (!title) return fail(400, "A note needs a title");
    if (notes.has(title)) return fail(409, "a note with this title already exists");
    if (notes.size >= MAX_NOTES) return fail(400, "The demo holds " + MAX_NOTES + " notes at most");
    return contentProblem(body.content) || write(title, body.content);
  }

  function update(title, body) {
    if (!notes.has(title)) return fail(404, "note not found");
    var next = body.new_title == null ? title : cleanTitle(body.new_title);
    if (!next) return fail(400, "A note needs a title");
    var problem = contentProblem(body.content);
    if (problem) return problem;
    if (next !== title) {
      if (notes.has(next)) return fail(409, "a note with this title already exists");
      notes.set(next, notes.get(title));
      notes.delete(title);
      recent = recent.map(function (t) { return t === title ? next : t; });
    }
    return write(next, body.content);
  }

  function search(query) {
    var needle = String(query || "").toLowerCase();
    if (!needle) return reply(200, []);
    return reply(200, listing().filter(function (n) {
      return (n.title + "\n" + notes.get(n.title).content).toLowerCase().indexOf(needle) !== -1;
    }).map(function (n) { return { title: n.title, score: 1 }; }));
  }

  function oneNote(method, title, body) {
    if (method === "PUT") return update(title, body);
    var note = notes.get(title);
    if (!note) return fail(404, "note not found");
    if (method === "DELETE") {
      notes.delete(title);
      recent = recent.filter(function (t) { return t !== title; });
      return reply(200, { ok: true });
    }
    recent = [title].concat(recent.filter(function (t) { return t !== title; }));
    return reply(200, { title: title, content: note.content, modified: note.modified });
  }

  function route(method, url, body) {
    var parts = url.pathname.replace(/^\/api\//, "").split("/").map(decodeURIComponent);
    if (parts[0] === "session") return reply(200, { logged_in: true, version: VERSION + " demo" });
    if (parts[0] === "search") return search(url.searchParams.get("q"));
    if (parts[0] === "files") return fail(403, "Uploads are switched off in the demo");
    if (parts[0] !== "notes") return fail(404, "Not part of the demo");
    if (parts.length === 1) return method === "POST" ? create(body) : reply(200, listing());
    if (parts[2] === "pin") {
      if (!notes.has(parts[1])) return fail(404, "note not found");
      notes.get(parts[1]).pinned = body.pinned === true;
      return reply(200, { title: parts[1], pinned: body.pinned === true });
    }
    return oneNote(method, parts[1], body);
  }

  window.fetch = function (input, options) {
    var url, body = {};
    try {
      url = new URL(typeof input === "string" ? input : input.url, location.href);
      if (options && typeof options.body === "string") body = JSON.parse(options.body) || {};
      if (url.pathname.indexOf("/api/") !== 0) return fail(404, "Not part of the demo");
      return route(((options && options.method) || "GET").toUpperCase(), url, body);
    } catch (e) {
      return fail(400, "That request could not be read");
    }
  };

  function applyHash() {
    var wanted = new URLSearchParams(location.hash.slice(1));
    if (!wanted.has("note") && !wanted.has("mode")) return;
    var title = wanted.get("note");
    var opened = title && notes.has(title) ? openNote(title) : Promise.resolve();
    opened.then(function () { switchMode(wanted.get("mode") === "markdown" ? "raw" : "wysiwyg"); });
  }
  window.addEventListener("hashchange", applyHash);

  var editor = document.getElementById("editor");
  var ready = new MutationObserver(function () {
    if (editor.hidden) return;
    ready.disconnect();
    applyHash();
  });
  ready.observe(editor, { attributes: true, attributeFilter: ["hidden"] });
})();
