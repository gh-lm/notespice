// Markdown-to-HTML converter checks that need no browser: node --test tests/converter.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadApp() {
  const anything = new Proxy(function () {}, {
    get: (target, key) => (key === Symbol.toPrimitive ? () => "" : anything),
    apply: () => anything,
    construct: () => anything,
    set: () => true,
  });
  const context = vm.createContext({
    document: anything, window: anything, navigator: anything, location: anything,
    getComputedStyle: anything, fetch: anything, setTimeout: () => 0, clearTimeout: () => {},
    console,
  });
  const source = fs.readFileSync(path.join(__dirname, "..", "static", "app.js"), "utf8");
  vm.runInContext(source, context, { timeout: 5000 });
  return (name, ...args) => vm.runInContext(name + "(" + args.map((a) => JSON.stringify(a)).join(",") + ")", context, { timeout: 2000 });
}

const call = loadApp();
const mdToHtml = (md) => call("mdToHtml", md);
const escapeMdText = (text) => call("escapeMdText", text);
const blocksOf = (md) => JSON.parse(call("((md) => { const s = { blocks: [] }; mdToHtml(md, s); return JSON.stringify(s.blocks.map((b) => [b.start, b.end, !!b.fn])); })", md));

test("a lone pipe line is text, not an endless table", () => {
  assert.strictEqual(mdToHtml("| a |"), "<p>| a |</p>");
  assert.match(mdToHtml("text\n| not a table |\nmore"), /\| not a table \|/);
});

test("a real table still becomes a table", () => {
  assert.match(mdToHtml("| a | b |\n| --- | --- |\n| 1 | 2 |"), /<table>/);
});

test("blank lines between text survive as breaks", () => {
  assert.strictEqual(mdToHtml("One\n\n<br>\nTwo"), "<p>One<br><br><br>Two</p>");
});

test("escaped symbols come back as plain text", () => {
  assert.strictEqual(mdToHtml("5 \\* 3 \\* 2"), "<p>5 * 3 * 2</p>");
  assert.strictEqual(mdToHtml("\\# not a heading"), "<p># not a heading</p>");
  assert.strictEqual(mdToHtml("1\\. not a list"), "<p>1. not a list</p>");
  assert.strictEqual(mdToHtml("\\- not a list"), "<p>- not a list</p>");
  assert.strictEqual(mdToHtml("`a\\*b`"), "<p><code>a\\*b</code></p>");
});

test("a quote in a link address cannot add attributes", () => {
  const html = mdToHtml('[x](https://a.example" onmouseover="alert(1))');
  assert.ok(!/" onmouseover="/.test(html), html);
});

test("a quote keeps its lines", () => {
  assert.strictEqual(mdToHtml("> line one\n> line two"), "<blockquote><p>line one<br>line two</p></blockquote>");
});

test("markup a note builds cannot be read again as markdown", () => {
  const html = mdToHtml("![a[b](c) d](x onerror=window.fired=1 y)");
  assert.ok(!/<img[^>]*onerror/.test(html), html);
});

test("a backslash before a code span leaves the span alone", () => {
  assert.strictEqual(mdToHtml("a\\\\`x`"), "<p>a\\<code>x</code></p>");
});

test("an escaped pipe stays inside its table cell", () => {
  assert.match(mdToHtml("| a | b |\n| --- | --- |\n| x \\| y | 2 |"), /<td>x \| y<\/td><td>2<\/td>/);
});

test("an escaped br line is text, not a blank line", () => {
  assert.strictEqual(mdToHtml("\\<br>"), "<p>&lt;br&gt;</p>");
});

test("italics inside bold", () => {
  assert.strictEqual(mdToHtml("**a *b* c**"), "<p><strong>a <em>b</em> c</strong></p>");
});

test("an indented line under a list item stays in the item", () => {
  assert.strictEqual(mdToHtml("- a\n  continued\n- b"), "<ul><li>a continued</li><li>b</li></ul>");
});

test("a longer fence holds a shorter one, and an indented fence closes", () => {
  assert.strictEqual(mdToHtml("````\n```\nx\n```\n````"), "<pre><code>```\nx\n```</code></pre>");
  assert.strictEqual(mdToHtml("- a\n  ```\n  x\n  ```\nend"), "<ul><li>a</li></ul><pre><code>x</code></pre><p>end</p>");
});

test("Windows line endings read the same as plain ones", () => {
  assert.strictEqual(mdToHtml("l1  \r\nl2\r\n\r\nl3"), mdToHtml("l1  \nl2\n\nl3"));
});


test("a soft line break is a break the caret and the toolbar can see", () => {
  assert.strictEqual(mdToHtml("one\ntwo"), '<p>one<br class="soft">two</p>');
  assert.strictEqual(mdToHtml("one  \ntwo"), "<p>one<br>two</p>");
});

test("a star with a space on both sides is plain text", () => {
  assert.strictEqual(mdToHtml("a * b * c and 2 * 3 * 4"), "<p>a * b * c and 2 * 3 * 4</p>");
  assert.strictEqual(mdToHtml("a ** b ** c ~~ d ~~"), "<p>a ** b ** c ~~ d ~~</p>");
  assert.strictEqual(mdToHtml("*a* **b** ~~c~~"), "<p><em>a</em> <strong>b</strong> <del>c</del></p>");
});

test("stars and underscores that cannot pair are saved bare", () => {
  assert.strictEqual(escapeMdText("2 * 3 * 4"), "2 * 3 * 4");
  assert.strictEqual(escapeMdText("*star"), "\\*star");
  assert.strictEqual(escapeMdText("snake_case"), "snake_case");
  assert.strictEqual(escapeMdText("_u_"), "\\_u\\_");
  assert.strictEqual(escapeMdText("C:\\Users"), "C:\\Users");
  assert.strictEqual(escapeMdText("a &amp; b & c"), "a \\&amp; b & c");
});

test("backslash escapes and entities read as CommonMark does", () => {
  assert.strictEqual(mdToHtml("\\_u\\_ \\$5 &amp; &#169; &copy;"), "<p>_u_ $5 &amp; \u00a9 &amp;copy;</p>");
});

test("a code span may hold backticks inside a longer fence", () => {
  assert.strictEqual(mdToHtml("``a`b`` and `` ` ``"), "<p><code>a`b</code> and <code>`</code></p>");
});

test("a link keeps its title and an address with brackets", () => {
  assert.strictEqual(mdToHtml('[x](https://e.com "tip")'), '<p><a href="https://e.com" title="tip">x</a></p>');
  assert.strictEqual(mdToHtml("[y](https://e.com/a_(b)) z"), '<p><a href="https://e.com/a_(b)">y</a> z</p>');
  assert.strictEqual(mdToHtml("![a \\[x\\]](p.png)"), '<p><img src="p.png" alt="a [x]"></p>');
});

test("a table keeps its column alignment", () => {
  assert.match(mdToHtml("| A | B | C |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |"), /<table data-align="left center right">/);
});

test("a typed line of pipes with no separator row stays in its paragraph", () => {
  assert.strictEqual(mdToHtml("text\n| a | b |\nmore"), '<p>text<br class="soft">| a | b |<br class="soft">more</p>');
});

test("each block remembers the lines it came from", () => {
  assert.deepStrictEqual(blocksOf("intro\n- a\n- b\noutro"), [[0, 1, false], [1, 3, false], [3, 4, false]]);
  assert.deepStrictEqual(blocksOf("\n\na\n\n\n# H\n"), [[2, 3, false], [5, 6, false]]);
  assert.deepStrictEqual(blocksOf("t[^1]\n\n[^1]: x\n\n```\ncode\n```"), [[0, 1, false], [2, 3, true], [4, 7, false]]);
  assert.match(call("((md) => mdToHtml(md, { blocks: [] }))", "a\n\n[^1]: x"), /^<p data-src="0">a<\/p><div class="footnotes" data-src="fn">/);
});

const sorted = (notes, key) => JSON.parse(call("((n, k) => JSON.stringify(sortNotes(n, k).map((x) => x.title)))", notes, key));
const LIST = [
  { title: "note 10", modified: 300, size: 5, pinned: false },
  { title: "Zebra", modified: 100, size: 90, pinned: true },
  { title: "note 2", modified: 200, size: 40, pinned: false },
  { title: "apple", modified: 400, size: 1, pinned: true },
];

test("the server's own order is kept for last used", () => {
  assert.deepStrictEqual(sorted(LIST, "used"), ["note 10", "Zebra", "note 2", "apple"]);
});

test("an order nobody offers leaves the list as it came", () => {
  assert.deepStrictEqual(sorted(LIST, "__proto__"), ["note 10", "Zebra", "note 2", "apple"]);
});

test("pinned notes stay on top in every order", () => {
  assert.deepStrictEqual(sorted(LIST, "az"), ["apple", "Zebra", "note 2", "note 10"]);
  assert.deepStrictEqual(sorted(LIST, "za"), ["Zebra", "apple", "note 10", "note 2"]);
  assert.deepStrictEqual(sorted(LIST, "edited"), ["apple", "Zebra", "note 10", "note 2"]);
  assert.deepStrictEqual(sorted(LIST, "oldest"), ["Zebra", "apple", "note 2", "note 10"]);
  assert.deepStrictEqual(sorted(LIST, "longest"), ["Zebra", "apple", "note 2", "note 10"]);
  assert.deepStrictEqual(sorted(LIST, "shortest"), ["apple", "Zebra", "note 10", "note 2"]);
});

const dateLabel = (edited, now) => call("((e, n) => dateLabel(e / 1000, new Date(n), 'en-GB'))", edited.getTime(), now.getTime());
const NOW = new Date(2026, 10, 27, 15, 0);

test("a note's date reads as a person would say it", () => {
  assert.match(dateLabel(new Date(2026, 10, 27, 0, 5), NOW), /^Today, .*\d/);
  assert.strictEqual(dateLabel(new Date(2026, 10, 26, 23, 55), NOW), "Yesterday");
  assert.strictEqual(dateLabel(new Date(2026, 10, 23, 12, 0), NOW), "Monday");
  const older = dateLabel(new Date(2026, 9, 2, 12, 0), NOW);
  assert.match(older, /2/);
  assert.doesNotMatch(older, /2026/);
  assert.match(dateLabel(new Date(2025, 11, 31, 12, 0), NOW), /2025/);
});

test("a note dated ahead of the clock shows its date", () => {
  assert.strictEqual(dateLabel(new Date(2026, 10, 28, 9, 0), NOW), "28 Nov");
  assert.strictEqual(dateLabel(new Date(2027, 0, 3, 9, 0), NOW), "3 Jan 2027");
});

const SAFE_ATTRS = new Set(["class", "href", "src", "alt", "title", "data-fn", "data-lang", "data-src", "data-align", "id", "type", "checked"]);
function decodeAttr(value) {
  return value.replace(/&#x([\da-f]+);?|&#(\d+);?|&(amp|lt|gt|quot|apos);/gi, (_, hex, dec, name) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(+dec) : { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[name.toLowerCase()]);
}
function attributesOf(html) {
  const found = [];
  for (const tag of html.matchAll(/<([a-z][a-z0-9]*)([^>]*)>/gi)) {
    let rest = tag[2];
    const re = /^\s+([^\s=>"']+)(?:="([^"]*)")?/;
    let m;
    while ((m = rest.match(re))) {
      found.push({ name: m[1].toLowerCase(), value: decodeAttr(m[2] || "") });
      rest = rest.slice(m[0].length);
    }
    if (rest.trim() !== "" && rest.trim() !== "/") found.push({ name: "unparsed:" + rest, value: "" });
  }
  return found;
}
function assertSafe(md) {
  const html = mdToHtml(md);
  for (const { name, value } of attributesOf(html)) {
    assert.ok(SAFE_ATTRS.has(name), "attribute " + name + " in " + html);
    if (name === "href" || name === "src") {
      const scheme = value.replace(/[\u0000- \u007f-\u009f\s]/g, "").match(/^([a-z][a-z0-9+.-]*):/i);
      assert.ok(!scheme || /^(https?|mailto)$/i.test(scheme[1]), name + "=" + JSON.stringify(value) + " from " + md);
    }
  }
}

test("a link address cannot run script, however it is written", () => {
  for (const dest of [
    "javascript\\:alert(1)", "java&#115;cript:alert(1)", "&#106;avascript:alert(1)", "javascript&#x3a;alert(1)",
    "&#106avascript:alert(1)", "javascript&#58alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)",
    "java\tscript:alert(1)", "\u0001javascript:alert(1)", "java\u0000script:alert(1)", "jav&#x09;ascript:alert(1)",
    "vbscript:msgbox(1)", "VBScript\\:msgbox(1)", "data:text/html,x", "data\\:text/html,x", "&#100;ata:text/html,x",
    "\\j\\a\\v\\a\\s\\c\\r\\i\\p\\t\\:alert(1)",
  ]) {
    assertSafe("[x](" + dest + ")");
    assertSafe("![i](" + dest + ")");
    assertSafe("[x](" + dest + ' "t")');
  }
});

test("a picture cannot be data: or script, even escaped", () => {
  assertSafe("![i](data\\:image/svg+xml,<svg onload=alert(1)>)");
  assertSafe("![i](data:image/svg+xml;base64,PHN2Zz4=)");
});

test("text in a title, a description or a footnote id stays inside its attribute", () => {
  for (const md of [
    '[a](https://e.com "![x](onmouseover=alert(document.domain)//)")',
    '[a](https://e.com "x\\" onmouseover=\\"alert(1)")',
    '[a](https://e.com "<img src=x onerror=alert(1)>")',
    '[a](https://e.com "&quot; onmouseover=&quot;alert(1)")',
    "note[^![x](onmouseover=alert(2)//)]",
    'note[^a" onmouseover="alert(1)]',
    "note[^<b onmouseover=alert(1)>]",
    "note[^`a\" onclick=\"x`]",
    '![a" onerror="alert(1)](p.png)',
    "![<img src=x onerror=alert(1)>](p.png)",
    "![`\" onerror=\"x`](p.png)",
    "![a &quot; onerror=&quot;x](p.png)",
    "```a\" onload=\"x\ncode\n```",
    "a\u00000\u0000b",
  ]) assertSafe(md);
});

test("a note's own NUL characters cannot pose as the converter's markers", () => {
  assert.strictEqual(mdToHtml("**b** \u00000\u0000"), "<p><strong>b</strong> \ufffd0\ufffd</p>");
});

test("a link keeps a safe address and its title as plain text", () => {
  assert.strictEqual(mdToHtml('[a](https://e.com/?a=1&b=2 "Tip &amp; <b>x</b>")'),
    '<p><a href="https://e.com/?a=1&amp;b=2" title="Tip &amp; &lt;b&gt;x&lt;/b&gt;">a</a></p>');
  assert.strictEqual(mdToHtml("[^a&amp;b]"), '<p><sup class="footnote-ref" data-fn="a&amp;b">a&amp;b</sup></p>');
});
