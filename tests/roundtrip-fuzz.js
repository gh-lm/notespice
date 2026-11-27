// Seeded Writer/Markdown round-trip stress test. Run: cargo build --release, then NODE_PATH=$(npm root -g) node tests/roundtrip-fuzz.js
"use strict";
const { chromium } = require("playwright");
const { start, setUp } = require("./server.js");

const PORT = parseInt(process.env.FUZZ_TEST_PORT, 10) || 8094;
const SEED = (parseInt(process.env.FUZZ_SEED, 10) || 20261127) >>> 0;
const DOCS = Math.max(1, parseInt(process.env.FUZZ_DOCS, 10) || 300);
const MAX_SHRINK = 40;
const KINDS = ["visible", "lost", "unstable", "view", "edit-last-lost", "edit-last-unstable", "edit-first-lost", "edit-first-unstable"];
const UNI = ["café", "naïve", "Ünïcödé", "日本語", "你好世界", "😀", "שלום", "مرحبا", "Привет", "ñandú"];
const LANGS = ["rust", "js", "python", "bash", "html", "json", ""];
const ALERTS = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"];
const ESCAPES = ["\\*", "\\_", "\\`", "\\#", "\\|", "\\[", "\\]", "\\\\"];
const WRAPS = [["**", "**"], ["*", "*"], ["~~", "~~"], ["`", "`"]];
const DOC_KINDS = ["heading", "para", "para", "list", "quote", "table", "code", "hr", "image", "footnote", "unicode"];

function rngFor(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  return { next, int, pick: (arr) => arr[int(arr.length)], chance: (p) => next() < p };
}

const word = (g) => "w" + (g.n++) + "x" + g.rng.int(1000);
const uni = (g) => g.rng.pick(UNI);
const block = (md, vis, hid) => ({ md, vis, hid });
const join = (acc, t) => { acc.vis.push(...t.vis); acc.hid.push(...t.hid); };

function addToken(g, acc, w, k, cell) {
  const { parts, vis, hid } = acc;
  if (k < 4) parts.push(WRAPS[k][0] + w + WRAPS[k][1]);
  else if (k === 4 && !cell) {
    const u = "https://example.com/p" + (g.n++);
    parts.push("[" + w + "](" + u + ")");
    hid.push(u.replace("https://", ""));
  } else if (k === 5) {
    const u = uni(g);
    vis.push(u); parts.push(u, w); vis.push(w); g.n++;
  } else if (k === 6) {
    const w2 = word(g);
    vis.push(w2); parts.push("**" + w + " *" + w2 + "***");
  } else if (k === 7) parts.push(w + " " + g.rng.pick(ESCAPES) + " " + word(g));
  else parts.push(w);
}

function text(g, cell) {
  const acc = { parts: [], vis: [], hid: [] };
  const cnt = 1 + g.rng.int(5);
  for (let i = 0; i < cnt; i++) {
    const w = word(g);
    acc.vis.push(w);
    addToken(g, acc, w, g.rng.int(16), cell);
  }
  const md = acc.parts.join(" ");
  return block(md, acc.vis.filter((w) => md.includes(w)), acc.hid);
}

function heading(g) {
  const t = text(g);
  return block("#".repeat(1 + g.rng.int(6)) + " " + t.md, t.vis, t.hid);
}

function para(g) {
  const acc = { vis: [], hid: [] };
  const lines = [];
  const nl = 1 + g.rng.int(3);
  for (let i = 0; i < nl; i++) {
    const t = text(g);
    join(acc, t);
    lines.push(t.md + (i < nl - 1 && g.rng.chance(0.4) ? "  " : ""));
  }
  return block(lines.join("\n"), acc.vis, acc.hid);
}

function long(g) {
  const ws = [];
  const c = 150 + g.rng.int(250);
  for (let i = 0; i < c; i++) ws.push(word(g));
  return block(ws.join(" "), ws.slice(), []);
}

const indent = (kind, depth) => (kind === "1" ? "   " : "  ").repeat(depth);

function listItem(g, st, depth, markOf) {
  const t = text(g);
  join(st, t);
  st.lines.push(indent(st.kind, depth) + markOf() + t.md);
}

function list(g) {
  const st = { kind: g.rng.pick(["-", "*", "+", "1", "task"]), lines: [], vis: [], hid: [] };
  const cnt = 1 + g.rng.int(4);
  for (let i = 0; i < cnt; i++) {
    listItem(g, st, 0, () => {
      if (st.kind === "1") return (i + 1) + ". ";
      if (st.kind === "task") return "- [" + (g.rng.chance(0.5) ? "x" : " ") + "] ";
      return st.kind + " ";
    });
    if (g.rng.chance(0.25)) {
      const c2 = 1 + g.rng.int(2);
      for (let j = 0; j < c2; j++) {
        listItem(g, st, 1, () => (st.kind === "1" ? (j + 1) + ". " : st.kind === "task" ? "- [ ] " : st.kind + " "));
      }
    }
  }
  return block(st.lines.join("\n"), st.vis, st.hid);
}

function quote(g) {
  const acc = { vis: [], hid: [] };
  const lines = [];
  if (g.rng.chance(0.4)) lines.push("> [!" + g.rng.pick(ALERTS) + "]");
  const nl = 1 + g.rng.int(3);
  for (let i = 0; i < nl; i++) {
    const t = text(g);
    join(acc, t);
    lines.push("> " + t.md);
  }
  return block(lines.join("\n"), acc.vis, acc.hid);
}

function tableCell(g, acc) {
  if (g.rng.chance(0.1)) {
    const w = word(g);
    acc.vis.push(w);
    return w + " \\| " + word(g);
  }
  const t = text(g, true);
  join(acc, t);
  return t.md.replace(/\n/g, " ");
}

function table(g) {
  const cols = 1 + g.rng.int(4);
  const rows = 1 + g.rng.int(3);
  const acc = { vis: [], hid: [] };
  const row = () => "| " + Array.from({ length: cols }, () => tableCell(g, acc)).join(" | ") + " |";
  const lines = [row(), "| " + Array(cols).fill("---").join(" | ") + " |"];
  for (let i = 0; i < rows; i++) lines.push(row());
  const md = lines.join("\n");
  return block(md, acc.vis.filter((w) => md.includes(w)), acc.hid);
}

function code(g) {
  const lang = g.rng.pick(LANGS);
  const lines = [];
  const vis = [];
  const nl = 1 + g.rng.int(4);
  for (let i = 0; i < nl; i++) {
    const w = word(g);
    vis.push(w);
    lines.push(g.rng.pick(["", "# ", "- ", "> ", "| ", "**", "    "]) + w + (g.rng.chance(0.2) ? " " + uni(g) : ""));
    if (g.rng.chance(0.15)) lines.push("");
  }
  return block("```" + lang + "\n" + lines.join("\n") + "\n```", vis, []);
}

const hr = (g) => block(g.rng.pick(["---", "***", "___"]), [], []);

function image(g) {
  const u = "example.com/i" + (g.n++) + ".png";
  return block("![" + word(g) + "](https://" + u + ")", [], [u]);
}

function footnote(g) {
  const id = "f" + (g.n++);
  const w = word(g);
  const d = word(g);
  return { ...block(w + "[^" + id + "]", [w], [d]), def: "[^" + id + "]: " + d };
}

function unicode(g) {
  const ws = [uni(g), uni(g), word(g)];
  return block(ws.join(" "), ws, []);
}

const BLOCKS = { heading, para, list, quote, table, code, hr, image, footnote, unicode };

function genDoc(index) {
  const g = { rng: rngFor((SEED + Math.imul(index + 1, 7919)) >>> 0), n: 0 };
  const { rng } = g;
  const cnt = 1 + rng.int(9);
  const blocks = [];
  for (let i = 0; i < cnt; i++) blocks.push(BLOCKS[rng.pick(DOC_KINDS)](g));
  if (index % 40 === 7) blocks.push(long(g));
  const gaps = [];
  for (let i = 0; i < blocks.length; i++) gaps.push(rng.chance(0.08) ? "\n\n\n" : rng.chance(0.03) ? "\n \n" : "\n\n");
  return { blocks, gaps, lead: rng.chance(0.05) ? "\n" : "", trail: rng.chance(0.2) ? "\n" : "" };
}

function render(doc) {
  const defs = doc.blocks.filter((b) => b.def).map((b) => b.def);
  let out = "";
  doc.blocks.forEach((b, i) => { out += (i ? doc.gaps[i % doc.gaps.length] : "") + b.md; });
  if (defs.length) out += (out ? "\n\n" : "") + defs.join("\n");
  return doc.lead + out + doc.trail;
}

function words(doc) {
  const vis = [];
  const hid = [];
  for (const b of doc.blocks) { vis.push(...b.vis); hid.push(...b.hid); }
  return { vis, hid };
}

const missing = (hay, ws) => ws.filter((w) => !hay.includes(w));

async function toRaw(page) { await page.click("#mode-raw"); await page.waitForFunction(() => mode === "raw"); }
async function toWriter(page) { await page.click("#mode-wysiwyg"); await page.waitForFunction(() => mode === "wysiwyg"); }

const getMd = (page) => page.evaluate(() => (mode === "wysiwyg"
  ? htmlToMd(el("wysiwyg-editor")).replace(/​/g, "")
  : el("raw-textarea").value));
const getText = (page) => page.evaluate(() => el("wysiwyg-editor").textContent.replace(/​/g, ""));

async function freshNote(page) {
  if (await page.evaluate(() => mode === "raw")) await toWriter(page);
  await page.click("#new-note-btn");
  await page.waitForFunction(
    () => document.getElementById("wysiwyg-editor").innerHTML === "<p></p>" &&
      document.getElementById("mode-wysiwyg").classList.contains("active"),
    { timeout: 10000 }
  );
  await page.click("#wysiwyg-editor");
}

async function trip(page, md) {
  await toRaw(page);
  await page.evaluate((m) => {
    writerLeftAs = null;
    el("raw-textarea").value = m;
    el("raw-textarea").dispatchEvent(new Event("input", { bubbles: true }));
  }, md);
  await toWriter(page);
  return { md: await getMd(page), text: await getText(page) };
}

async function viewMatches(page) {
  const built = await getMd(page);
  await page.evaluate(() => { bodyDirty = true; });
  await toRaw(page);
  return (await getMd(page)) === built;
}

async function edit(page, where) {
  const ok = await page.evaluate((w) => {
    const ed = el("wysiwyg-editor");
    const kids = Array.from(ed.childNodes).filter((k) => k.nodeType === 1);
    const blk = w === "first" ? kids[0] : kids[kids.length - 1];
    if (!blk || !blk.textContent.trim()) return false;
    const walker = document.createTreeWalker(blk, NodeFilter.SHOW_TEXT);
    let last = null;
    let t;
    while ((t = walker.nextNode())) last = t;
    const r = document.createRange();
    if (last) r.setStart(last, last.textContent.length); else r.setStart(blk, 0);
    r.collapse(true);
    ed.focus();
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
    return true;
  }, where);
  if (!ok) return false;
  await page.keyboard.press("Enter");
  await page.keyboard.type("zzedit" + where);
  return true;
}

async function checkEdits(page, src, all, only, fails) {
  for (const where of ["last", "first"]) {
    if (only && !only.startsWith("edit-" + where)) continue;
    await trip(page, src);
    if (!(await edit(page, where))) continue;
    const m = await getMd(page);
    const lost = missing(m, all.concat(["zzedit" + where]));
    if (lost.length) fails["edit-" + where + "-lost"] = "after edit lost " + JSON.stringify(lost.slice(0, 5)) + " got " + JSON.stringify(m.slice(0, 300));
    const again = await trip(page, m);
    if (again.md !== m) fails["edit-" + where + "-unstable"] = { first: m, second: again.md };
  }
}

async function runDoc(page, doc, only) {
  const src = render(doc);
  const { vis, hid } = words(doc);
  const all = vis.concat(hid);
  const fails = {};
  await freshNote(page);
  const r1 = await trip(page, src);
  const lostVis = missing(r1.text, vis);
  if (lostVis.length) fails.visible = "Writer lacks " + JSON.stringify(lostVis.slice(0, 5));
  const lostAll = missing(r1.md, all);
  if (lostAll.length) fails.lost = "Markdown lost " + JSON.stringify(lostAll.slice(0, 5));
  if (!only || only === "unstable" || only === "view") {
    const r2 = await trip(page, r1.md);
    if (r2.md !== r1.md) fails.unstable = { first: r1.md, second: r2.md };
    if (!(await viewMatches(page))) fails.view = "Markdown view differs from Writer output";
  }
  await checkEdits(page, src, all, only, fails);
  return { changed: r1.md !== src, fails };
}

const stillFails = (page, kind) => async (d) => {
  if (!d.blocks.length) return false;
  const r = await runDoc(page, d, kind === "changed" ? "x-none" : kind);
  return kind === "changed" ? r.changed : kind in r.fails;
};

async function shrinkBlocks(doc, still) {
  let cur = doc;
  for (let again = true; again;) {
    again = false;
    for (let i = 0; i < cur.blocks.length; i++) {
      const cand = { ...cur, blocks: cur.blocks.filter((_, j) => j !== i) };
      if (await still(cand)) { cur = cand; again = true; break; }
    }
  }
  return cur;
}

async function shrinkLines(cur, src, still) {
  const cw = words(cur);
  for (let again = true; again;) {
    again = false;
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const cand = lines.filter((_, j) => j !== i).join("\n");
      if (!cand) continue;
      const keep = (ws) => ws.filter((w) => cand.includes(w));
      const d = { blocks: [{ md: cand, vis: keep(cw.vis), hid: keep(cw.hid) }], gaps: ["\n\n"], lead: "", trail: "" };
      if (await still(d)) { src = cand; again = true; break; }
    }
  }
  return src;
}

async function shrink(page, doc, kind) {
  const still = stillFails(page, kind);
  const cur = await shrinkBlocks(doc, still);
  const src = render(cur);
  return kind === "changed" ? src : shrinkLines(cur, src, still);
}

async function fuzzAll(page) {
  const res = { pass: 0, fail: 0, failures: [], changedCases: [] };
  for (let i = 0; i < DOCS; i++) {
    const doc = genDoc(i);
    let r;
    try { r = await runDoc(page, doc); } catch (e) {
      res.fail++;
      res.failures.push({ index: i, kind: "error", error: String(e), md: render(doc) });
      console.log("FAIL  doc " + i + " error " + String(e).split("\n")[0]);
      continue;
    }
    if (r.changed) res.changedCases.push({ index: i, doc });
    for (const k of KINDS) {
      if (k in r.fails) { res.fail++; res.failures.push({ index: i, kind: k, detail: r.fails[k], doc }); console.log("FAIL  doc " + i + " " + k); }
      else res.pass++;
    }
    if (i % 50 === 49) console.log("... " + (i + 1) + " documents done");
  }
  return res;
}

async function cleanup(page, existing) {
  let left = -1;
  for (let tries = 0; tries < 4 && left !== 0; tries++) {
    await page.waitForTimeout(1500);
    left = await page.evaluate(async (keep) => {
      for (const n of await apiJson("/notes")) {
        if (!keep.includes(n.title)) await api("/notes/" + encodeURIComponent(n.title), { method: "DELETE" });
      }
      return (await apiJson("/notes")).filter((n) => !keep.includes(n.title)).length;
    }, Array.from(existing));
  }
  return left;
}

async function reportFailures(page, failures) {
  const seen = new Set();
  let shrunk = 0;
  for (const f of failures) {
    if (!f.doc) { console.log("doc " + f.index + " error: " + f.error); continue; }
    let snip = "(not shrunk)";
    if (shrunk < MAX_SHRINK) { shrunk++; snip = await shrink(page, f.doc, f.kind); }
    const key = f.kind + "|" + snip;
    if (seen.has(key)) continue;
    seen.add(key);
    console.log("--- FAIL doc " + f.index + " (seed " + SEED + ") " + f.kind);
    console.log("minimal Markdown: " + JSON.stringify(snip));
    console.log("detail: " + JSON.stringify(f.detail).slice(0, 600));
  }
}

async function reportChanged(page, changedCases) {
  const seen = new Set();
  let shown = 0;
  let shrunk = 0;
  for (const c of changedCases) {
    if (shrunk >= MAX_SHRINK) break;
    shrunk++;
    const snip = await shrink(page, c.doc, "changed");
    if (seen.has(snip)) continue;
    seen.add(snip);
    if (shown++ >= 15) continue;
    await freshNote(page);
    const r = await trip(page, snip);
    console.log("--- NORMAL FORM doc " + c.index + ": " + JSON.stringify(snip) + "  ->  " + JSON.stringify(r.md));
  }
}

async function fuzz(page, lc) {
  const existing = new Set(await page.evaluate(async () => (await apiJson("/notes")).map((n) => n.title)));
  console.log("Seed " + SEED + ", " + DOCS + " documents, locale " + lc);
  const res = await fuzzAll(page);
  if ((await cleanup(page, existing)) === 0) res.pass++;
  else { res.fail++; console.log("FAIL  notes left behind"); }
  console.log("=====================================");
  console.log("TOTAL PASS: " + res.pass + "   FAIL: " + res.fail);
  console.log("Documents whose first trip changed the Markdown (normal form, stable): " + res.changedCases.length + " of " + DOCS);
  await reportFailures(page, res.failures);
  await reportChanged(page, res.changedCases);
  await cleanup(page, existing);
  return res.fail ? 1 : 0;
}

async function main() {
  const lc = process.env.LC_ALL || process.env.LANG || "C";
  const server = await start(PORT);
  let browser;
  try {
    browser = await chromium.launch({ args: ["--no-sandbox"] });
    const page = await browser.newPage({
      viewport: { width: 1400, height: 900 },
      locale: /en_GB/.test(lc) ? "en-GB" : "en-US",
    });
    await setUp(page, server);
    process.exitCode = await fuzz(page, lc);
  } finally {
    if (browser) await browser.close();
    server.stop();
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
