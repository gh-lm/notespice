// The website demo's stand-in server, run without a browser: node --test tests/demo.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadDemo() {
  const window = { addEventListener() {} };
  const context = vm.createContext({
    window,
    document: {
      documentElement: { classList: { add() {} } },
      getElementById: () => ({ hidden: true }),
    },
    navigator: {},
    location: { href: "https://notespice.org/demo/", hash: "" },
    MutationObserver: class { observe() {} disconnect() {} },
    Date: class extends Date { static now() { return 1764250000000; } },
    URL, URLSearchParams, Response, TextEncoder, Promise, JSON, Map, Array, String, Math,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "tools", "demo.js"), "utf8"), context);
  const call = async (url, method, body) => {
    const res = await window.fetch(url, method ? { method, body: JSON.stringify(body) } : undefined);
    return { status: res.status, body: await res.json() };
  };
  return call;
}

test("a refused save leaves the note's title as it was", async () => {
  const call = loadDemo();
  await call("/api/notes", "POST", { title: "constructor", content: "x" });
  const refused = await call("/api/notes/constructor", "PUT", { content: "y".repeat(200001), new_title: "renamed one" });
  assert.strictEqual(refused.status, 413);
  const titles = (await call("/api/notes")).body.map((n) => n.title);
  assert.ok(titles.includes("constructor"), titles.join());
  assert.ok(!titles.includes("renamed one"), titles.join());
});

test("a malformed address is refused politely", async () => {
  const call = loadDemo();
  assert.strictEqual((await call("/api/notes/%E0%A4%A")).status, 400);
});

test("a note's size is counted in bytes, as the server counts it", async () => {
  const call = loadDemo();
  await call("/api/notes", "POST", { title: "accents", content: "\u00e9\u00e9" });
  const note = (await call("/api/notes")).body.find((n) => n.title === "accents");
  assert.strictEqual(note.size, 4);
});
