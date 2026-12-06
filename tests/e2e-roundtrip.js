// Notespice end-to-end Writer <-> Markdown round-trip suite.
const { chromium } = require('playwright');

const server = require('./server');

const SINK = [
  '# Trip notes',
  '',
  'Plain text with **bold**, *italic*, ~~strike~~, and `code`.',
  '',
  '## Lists',
  '',
  '- one',
  '- two **bold item**',
  '  - nested',
  '',
  '1. first',
  '2. second',
  '',
  '- [ ] todo',
  '- [x] done',
  '',
  '> a quote with **bold** inside',
  '',
  '> [!WARNING]',
  '> caution text',
  '',
  '```rust',
  'let x = 1;',
  '```',
  '',
  '| A | B |',
  '| --- | --- |',
  '| **1** | `2` |',
  '',
  'Link: [site](https://example.com) and image: ![alt](https://example.com/i.png)',
  '',
  'Footnote ref[^1]',
  '',
  '---',
  '',
  '[^1]: the footnote text',
].join('\n');

const MD_CASES = [
  { name: 'two paragraphs', md: 'One.\n\nTwo.' },
  { name: 'soft break', md: 'a\nb' },
  { name: 'hard break (2 spaces)', md: 'a  \nb' },
  { name: 'explicit <br> line', md: 'a\n\n<br>\nb' },
  { name: 'headings 1-6', md: '# A\n\n## B\n\n### C\n\n#### D\n\n##### E\n\n###### F' },
  { name: 'bold', md: 'x **a** y' },
  { name: 'italic', md: 'x *a* y' },
  { name: 'strike', md: 'x ~~a~~ y' },
  { name: 'inline code', md: 'x `a` y' },
  { name: 'nested bold-italic', md: '**a *b* c**' },
  { name: 'all inline mixed', md: 'a **b** *c* ~~d~~ `e` f' },
  { name: 'link', md: '[label](https://example.com)' },
  { name: 'image', md: '![alt](https://example.com/i.png)' },
  { name: 'bullet list', md: '- a\n- b' },
  { name: 'numbered list', md: '1. a\n2. b' },
  { name: 'nested list', md: '- a\n  - b\n- c' },
  { name: 'task list', md: '- [ ] a\n- [x] b' },
  { name: 'list with bold', md: '- **a**\n- b' },
  { name: 'quote plain', md: '> a' },
  { name: 'quote with bold', md: '> **a** and b' },
  { name: 'callout', md: '> [!TIP]\n> stay hydrated' },
  { name: 'code block', md: '```\nx = 1\n```' },
  { name: 'code block with lang', md: '```rust\nlet x = 1;\n```' },
  { name: 'hr between paras', md: 'a\n\n---\n\nb' },
  { name: 'table', md: '| A | B |\n| --- | --- |\n| 1 | 2 |' },
  { name: 'table with inline fmt', md: '| A | B |\n| --- | --- |\n| **1** | `2` |' },
  { name: 'footnote', md: 'a[^1]\n\n[^1]: note text' },
  { name: 'heading with bold', md: '# A **b**' },
  { name: 'kitchen sink', md: SINK },
  { name: 'code block ending in a blank line', md: '```\ncode\n\n```' },
  { name: 'callout with no body', md: '> [!TIP]' },
  { name: 'text that looks like an HTML tag', md: 'a \\<b> c' },
];

(async () => {
  const running = await server.start(Number(process.env.ROUNDTRIP_TEST_PORT || 8096));
  const browser = await chromium.launch({
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

  async function cmd(name) {
    const onBar = page.locator('#format-bar > [data-cmd="' + name + '"]');
    if (await onBar.count() && await onBar.isVisible()) return onBar.click();
    await page.click('#format-bar .more-btn');
    await page.click('.more-panel [data-cmd="' + name + '"]');
  }
  async function callout(value) {
    await page.click('#format-bar .more-btn');
    await page.selectOption('#alert-select', value);
  }

  async function clickAndAnswer(name, answers) {
    await cmd(name);
    await page.waitForSelector('.ask-panel', { timeout: 5000 });
    const boxes = await page.$$('.ask-panel .ask-field input');
    for (let i = 0; i < answers.length; i++) await boxes[i].fill(answers[i]);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.ask-panel', { state: 'detached', timeout: 5000 });
  }

  await server.setUp(page, running);


  async function freshNote() {
    await page.click('#new-note-btn');
    await page.waitForFunction(
      () => document.getElementById('wysiwyg-editor').innerHTML === '<p></p>' &&
            document.getElementById('mode-wysiwyg').classList.contains('active'),
      { timeout: 10000 }
    );
    await page.click('#wysiwyg-editor');
  }

  async function toRaw() { await page.click('#mode-raw'); await page.waitForFunction(() => mode === 'raw'); }
  async function toWriter() { await page.click('#mode-wysiwyg'); await page.waitForFunction(() => mode === 'wysiwyg'); }
  async function rebuild() {
    await toRaw();
    await page.evaluate(() => { writerLeftAs = null; });
    await toWriter();
  }
  const getMd = () => page.evaluate(() => (mode === 'wysiwyg'
    ? htmlToMd(el('wysiwyg-editor')).replace(/\u200B/g, '')
    : el('raw-textarea').value));
  const getDom = () => page.evaluate(() => document.getElementById('wysiwyg-editor').innerHTML);

  const failures = [];
  let passCount = 0;

  function record(name, ok, detail) {
    if (ok) { passCount++; console.log('PASS  ' + name); }
    else { failures.push({ name, ...detail }); console.log('FAIL  ' + name + '  ' + JSON.stringify(detail)); }
  }
  const existing = new Set(await page.evaluate(async () => (await apiJson('/notes')).map((n) => n.title)));
  try {


  console.log('===== PART A: markdown -> Writer -> markdown =====');
  for (const c of MD_CASES) {
    await freshNote();
    await toRaw();
    await page.evaluate((md) => {
      el('raw-textarea').value = md;
      el('raw-textarea').dispatchEvent(new Event('input', { bubbles: true }));
    }, c.md);
    await toWriter();
    const md1 = await getMd();
    await rebuild();
    const md2 = await getMd();
    const ok = md1 === c.md && md2 === c.md;
    record('A: ' + c.name, ok, ok ? {} : { expected: c.md, got1: md1, got2: md2 });
  }

  console.log('===== PART B: Writer actions -> markdown =====');

  async function typeAndSelectAll(text) {
    await page.keyboard.type(text);
    await page.keyboard.press('Control+a');
  }
  async function selectSubstring(sub) {
    await page.evaluate((sub) => {
      const ed = document.getElementById('wysiwyg-editor');
      const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = walker.nextNode())) {
        const idx = n.textContent.indexOf(sub);
        if (idx !== -1) {
          const r = document.createRange();
          r.setStart(n, idx);
          r.setEnd(n, idx + sub.length);
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(r);
          return;
        }
      }
      throw new Error('substring not found: ' + sub);
    }, sub);
  }

  async function actionCase(name, actions, check) {
    await freshNote();
    try {
      await actions();
    } catch (e) {
      record('B: ' + name, false, { error: String(e) });
      return;
    }
    const dom = await getDom();
    const md1 = await getMd();
    await rebuild();
    const md2 = await getMd();
    const res = check(md1);
    const stable = md1 === md2;
    record('B: ' + name, res === true && stable,
      res === true && stable ? {} : { dom, md1, md2, why: res === true ? 'unstable round-trip' : res });
  }

  async function loadMd(md) {
    await toRaw();
    await page.evaluate((md) => {
      el('raw-textarea').value = md;
      el('raw-textarea').dispatchEvent(new Event('input', { bubbles: true }));
    }, md);
    await toWriter();
  }

  await actionCase('Enter after a table above a callout keeps the typed word',
    async () => {
      await loadMd('| a | b |\n| --- | --- |\n| c | d |\n\n> [!WARNING]\n> x');
      await page.evaluate(() => placeCaret(Array.from(document.querySelectorAll('#wysiwyg-editor td')).pop(), true));
      await page.keyboard.press('Enter');
      await page.keyboard.type('kept');
    },
    (md) => (/\| d \|\n\nkept\n\n> \[!WARNING\]\n> x/.test(md) ? true : 'typed word lost or misplaced'));

  await actionCase('Enter after a table above a code block starts a new paragraph',
    async () => {
      await loadMd('| a | b |\n| --- | --- |\n| c | d |\n\n```\nx\n```');
      await page.evaluate(() => placeCaret(Array.from(document.querySelectorAll('#wysiwyg-editor td')).pop(), true));
      await page.keyboard.press('Enter');
      await page.keyboard.type('kept');
    },
    (md) => (/\| d \|\n\nkept\n\n```\nx\n```/.test(md) ? true : 'typed word went into the code block'));

  await actionCase('typing into an empty callout keeps the text',
    async () => {
      await loadMd('> [!TIP]');
      await page.evaluate(() => placeCaret(document.querySelector('#wysiwyg-editor .md-alert p:not(.md-alert-title)'), false));
      await page.keyboard.type('kept');
    },
    (md) => (md === '> [!TIP]\n> kept' ? true : 'callout text lost'));

  await actionCase('a typed HTML tag stays text in other Markdown readers',
    async () => { await page.keyboard.type('a <b> c'); },
    (md) => (md === 'a \\<b> c' ? true : 'tag not escaped'));

  await actionCase('type, select-all, Bold button',
    async () => { await typeAndSelectAll('hello world'); await cmd('bold'); },
    (md) => md === '**hello world**' || 'expected **hello world**, got ' + JSON.stringify(md));

  await actionCase('type, select-all, Ctrl+B',
    async () => { await typeAndSelectAll('hello world'); await page.click('#wysiwyg-editor'); await page.keyboard.press('Control+a'); await page.keyboard.press('Control+b'); },
    (md) => md === '**hello world**' || 'expected **hello world**, got ' + JSON.stringify(md));

  await actionCase('partial selection Bold',
    async () => { await page.keyboard.type('one two three'); await selectSubstring('two'); await cmd('bold'); },
    (md) => md === 'one **two** three' || 'got ' + JSON.stringify(md));

  await actionCase('bold then unbold (toggle twice)',
    async () => { await typeAndSelectAll('plain again'); await cmd('bold'); await page.keyboard.press('Control+a'); await cmd('bold'); },
    (md) => md === 'plain again' || 'got ' + JSON.stringify(md));

  await actionCase('Italic button',
    async () => { await typeAndSelectAll('slanted'); await cmd('italic'); },
    (md) => md === '*slanted*' || 'got ' + JSON.stringify(md));

  await actionCase('Strike button',
    async () => { await typeAndSelectAll('gone'); await cmd('strike'); },
    (md) => md === '~~gone~~' || 'got ' + JSON.stringify(md));

  await actionCase('Inline code button',
    async () => { await typeAndSelectAll('let x'); await cmd('code'); },
    (md) => md === '`let x`' || 'got ' + JSON.stringify(md));

  await actionCase('bold+italic stacked',
    async () => { await typeAndSelectAll('both'); await cmd('bold'); await page.keyboard.press('Control+a'); await cmd('italic'); },
    (md) => (md === '***both***' || md === '**_both_**' || md === '***both***') || 'got ' + JSON.stringify(md));

  await actionCase('Heading 2 via dropdown',
    async () => { await page.keyboard.type('section title'); await page.selectOption('#heading-select', 'H2'); },
    (md) => md === '## section title' || 'got ' + JSON.stringify(md));

  await actionCase('Heading 1 then back to paragraph',
    async () => { await page.keyboard.type('was heading'); await page.selectOption('#heading-select', 'H1'); await page.selectOption('#heading-select', 'P'); },
    (md) => md === 'was heading' || 'got ' + JSON.stringify(md));

  await actionCase('bullet list, two items via Enter',
    async () => { await page.keyboard.type('first'); await cmd('ul'); await page.click('#wysiwyg-editor'); await page.keyboard.press('End'); await page.keyboard.press('Enter'); await page.keyboard.type('second'); },
    (md) => md === '- first\n- second' || 'got ' + JSON.stringify(md));

  await actionCase('numbered list, two items via Enter',
    async () => { await page.keyboard.type('first'); await cmd('ol'); await page.click('#wysiwyg-editor'); await page.keyboard.press('End'); await page.keyboard.press('Enter'); await page.keyboard.type('second'); },
    (md) => md === '1. first\n2. second' || 'got ' + JSON.stringify(md));

  await actionCase('nested list via Indent',
    async () => {
      await page.keyboard.type('parent'); await cmd('ul');
      await page.click('#wysiwyg-editor'); await page.keyboard.press('End');
      await page.keyboard.press('Enter'); await page.keyboard.type('child');
      await cmd('indent');
    },
    (md) => md === '- parent\n  - child' || 'got ' + JSON.stringify(md));

  await actionCase('checklist button + typing',
    async () => { await cmd('checklist'); await page.keyboard.type('buy milk'); },
    (md) => md === '- [ ] buy milk' || 'got ' + JSON.stringify(md));

  await actionCase('Blockquote button',
    async () => { await page.keyboard.type('quoted words'); await cmd('quote'); },
    (md) => md === '> quoted words' || 'got ' + JSON.stringify(md));

  await actionCase('Code block button',
    async () => { await page.keyboard.type('x = 1'); await cmd('codeblock'); },
    (md) => md === '```\nx = 1\n```' || 'got ' + JSON.stringify(md));

  await actionCase('HR button after text',
    async () => { await page.keyboard.type('above'); await page.keyboard.press('End'); await cmd('hr'); await page.keyboard.type('below'); },
    (md) => md === 'above\n\n---\n\nbelow' || 'got ' + JSON.stringify(md));

  await actionCase('Link button with selected text',
    async () => { await typeAndSelectAll('click here'); await clickAndAnswer('link', ['https://example.com']); },
    (md) => md === '[click here](https://example.com)' || 'got ' + JSON.stringify(md));

  await actionCase('Link button, no selection',
    async () => { await clickAndAnswer('link', ['https://example.com']); },
    (md) => md === '[https://example.com](https://example.com)' || 'got ' + JSON.stringify(md));

  await actionCase('Image by URL button',
    async () => { await clickAndAnswer('image', ['https://example.com/pic.png', 'a picture']); },
    (md) => md === '![a picture](https://example.com/pic.png)' || 'got ' + JSON.stringify(md));

  await actionCase('Callout dropdown',
    async () => { await callout('TIP'); },
    (md) => md === '> [!TIP]\n> Add a note here.' || 'got ' + JSON.stringify(md));

  await actionCase('Table button 2x1',
    async () => { await clickAndAnswer('table', ['2', '1']); },
    (md) => md.startsWith('| Header 1 | Header 2 |') || 'got ' + JSON.stringify(md));

  await actionCase('Bullet list takes only the line the caret is on',
    async () => {
      await page.keyboard.type('One');
      await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
      await page.keyboard.type('Two');
      await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
      await page.keyboard.type('Three');
      await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
      await cmd('ul');
    },
    (md) => md === 'One\n\n<br>\n\n- Two\n\nThree' || 'got ' + JSON.stringify(md));

  await actionCase('Caret stays put when a line becomes a list',
    async () => {
      await page.keyboard.type('Milk');
      await cmd('ul');
      await page.keyboard.type(' and eggs');
    },
    (md) => md === '- Milk and eggs' || 'got ' + JSON.stringify(md));

  await actionCase('Enter after a heading starts a paragraph',
    async () => {
      await page.keyboard.type('Head');
      await page.selectOption('#heading-select', 'H2');
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await page.keyboard.type('body');
    },
    (md) => md === '## Head\n\nbody' || 'got ' + JSON.stringify(md));

  await actionCase('Typed markdown symbols stay text',
    async () => { await page.keyboard.type('- not a list, 5 * 3'); },
    (md) => md === '\\- not a list, 5 * 3' || 'got ' + JSON.stringify(md));

  await actionCase('Callout on a line with text keeps both',
    async () => {
      await page.keyboard.type('hello');
      await callout('NOTE');
    },
    (md) => md === 'hello\n\n> [!NOTE]\n> Add a note here.' || 'got ' + JSON.stringify(md));

  await actionCase('Text typed after a footnote marker is kept',
    async () => {
      await page.keyboard.type('some text');
      await cmd('footnote');
      await page.keyboard.type(' more');
    },
    (md) => /^some text\[\^1\] more/.test(md) || 'got ' + JSON.stringify(md));

  await actionCase('Enter in a checklist makes another box',
    async () => {
      await cmd('checklist');
      await page.keyboard.type('a');
      await page.keyboard.press('Enter');
      await page.keyboard.type('b');
    },
    (md) => md === '- [ ] a\n- [ ] b' || 'got ' + JSON.stringify(md));

  await actionCase('Bold over two lines is marked on each line',
    async () => {
      await page.keyboard.type('one');
      await page.keyboard.press('Enter');
      await page.keyboard.type('two');
      await page.keyboard.press('Control+a');
      await cmd('bold');
    },
    (md) => md === '**one**  \n**two**' || 'got ' + JSON.stringify(md));

  await actionCase('Footnote button',
    async () => { await page.keyboard.type('some text'); await cmd('footnote'); },
    (md) => /some text\[\^1\]/.test(md) || 'got ' + JSON.stringify(md));

  await actionCase('bold inside list item',
    async () => {
      await page.keyboard.type('item'); await cmd('ul');
      await selectSubstring('item'); await cmd('bold');
    },
    (md) => md === '- **item**' || 'got ' + JSON.stringify(md));

  await actionCase('type, Enter, type, bold second line',
    async () => {
      await page.keyboard.type('line one');
      await page.keyboard.press('Enter');
      await page.keyboard.type('line two');
      await selectSubstring('line two');
      await cmd('bold');
    },
    (md) => md === 'line one  \n**line two**' || 'got ' + JSON.stringify(md));


  await actionCase('single Enter = GFM hard break',
    async () => { await page.keyboard.type('A'); await page.keyboard.press('Enter'); await page.keyboard.type('B'); },
    (md) => md === 'A  \nB' || 'got ' + JSON.stringify(md));

  await actionCase('code block with two lines',
    async () => {
      await page.keyboard.type('a'); await cmd('codeblock');
      await page.click('#wysiwyg-editor pre'); await page.keyboard.press('End');
      await page.keyboard.press('Enter'); await page.keyboard.type('b');
    },
    (md) => md === '```\na\nb\n```' || 'got ' + JSON.stringify(md));

  await actionCase('code block below existing text leaves that text alone',
    async () => {
      await page.keyboard.type('intro');
      await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
      await cmd('codeblock');
      await page.keyboard.type('CODE');
    },
    (md) => md === 'intro\n\n```\nCODE\n```' || 'got ' + JSON.stringify(md));

  await actionCase('code block on the middle line keeps the lines around it',
    async () => {
      await page.keyboard.type('one'); await page.keyboard.press('Enter');
      await page.keyboard.type('two'); await page.keyboard.press('Enter');
      await page.keyboard.type('three');
      await selectSubstring('two');
      await page.keyboard.press('ArrowRight');
      await cmd('codeblock');
    },
    (md) => (/one/.test(md) && /three/.test(md) && /```\s*\ntwo\s*\n```/.test(md))
      || 'got ' + JSON.stringify(md));

  await actionCase('code block after several Enters is empty, not full of blank lines',
    async () => {
      for (let i = 0; i < 5; i++) await page.keyboard.press('Enter');
      await cmd('codeblock');
    },
    (md) => md === '<br>\n<br>\n<br>\n<br>\n<br>\n\n```\n```' || 'got ' + JSON.stringify(md));

  await actionCase('several Enters after text, then a code block, keeps the text',
    async () => {
      await page.keyboard.type('some text');
      for (let i = 0; i < 5; i++) await page.keyboard.press('Enter');
      await cmd('codeblock');
    },
    (md) => md === 'some text\n\n<br>\n<br>\n<br>\n\n```\n```' || 'got ' + JSON.stringify(md));

  await actionCase('double Enter escapes a code block and typing continues after it',
    async () => {
      await cmd('codeblock');
      await page.keyboard.type('code');
      await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
      await page.keyboard.type('after');
    },
    (md) => md === '```\ncode\n```\n\nafter' || 'got ' + JSON.stringify(md));

  await actionCase('exit list with double Enter',
    async () => {
      await page.keyboard.type('first'); await cmd('ul');
      await page.click('#wysiwyg-editor'); await page.keyboard.press('End');
      await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
      await page.keyboard.type('after');
    },
    (md) => md === '- first\n\nafter' || 'got ' + JSON.stringify(md));

  await actionCase('quote with bold via UI',
    async () => {
      await page.keyboard.type('a b');
      await selectSubstring('a');
      await cmd('bold');
      await cmd('quote');
    },
    (md) => md === '> **a** b' || 'got ' + JSON.stringify(md));

  console.log('===== PART C: Writer faults =====');
  const run = Math.random().toString(36).slice(2, 8);
  let noteCount = 0;

  async function openWith(md) {
    const title = 'C ' + run + ' ' + (++noteCount);
    await page.evaluate(async ([t, c]) => {
      if (mode !== 'wysiwyg') switchMode('wysiwyg');
      await api('/notes', { method: 'POST', body: JSON.stringify({ title: t, content: c }) });
      await openNote(t);
    }, [title, md]);
    return title;
  }
  async function saved(title) {
    await page.waitForFunction(() => !savePending && !saveInFlight, null, { timeout: 10000 });
    return page.evaluate(async (t) => (await apiJson('/notes/' + encodeURIComponent(t))).content, title);
  }
  async function caretIn(text, offset) {
    await page.evaluate(([text, offset]) => {
      const ed = el('wysiwyg-editor');
      ed.focus();
      const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const at = n.textContent.indexOf(text);
        if (at === -1) continue;
        const r = document.createRange();
        r.setStart(n, at + (offset === undefined ? text.length : offset));
        r.collapse(true);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        return;
      }
      throw new Error('text not found: ' + text);
    }, [text, offset]);
  }
  async function caretAtEnd() {
    await page.evaluate(() => {
      const ed = el('wysiwyg-editor');
      ed.focus();
      const r = document.createRange();
      r.selectNodeContents(ed);
      r.collapse(false);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
  }
  function expectSame(name, got, want) {
    record('C: ' + name, got === want, got === want ? {} : { expected: want, got });
  }
  async function check(name, fn) {
    try { await fn(); } catch (e) { record('C: ' + name, false, { error: String(e) }); }
  }

  await check('Enter alone is saved, and shows in the Markdown view', async () => {
    const t = await openWith('onetwo');
    await caretIn('onetwo', 3);
    await page.keyboard.press('Enter');
    expectSame('Enter alone is saved', await saved(t), 'one  \ntwo');
    await toRaw();
    expectSame('Markdown view shows the break', await page.inputValue('#raw-textarea'), 'one  \ntwo');
    await toWriter();
  });

  await check('Undo after a list button', async () => {
    await freshNote();
    await page.keyboard.type('hello');
    await cmd('ul');
    await page.keyboard.press('Control+z');
    expectSame('Undo of a bullet list keeps the text', await getMd(), 'hello');
    await page.keyboard.press('Control+Shift+z');
    expectSame('Redo brings the list back', await getMd(), '- hello');
    await page.click('#undo-btn');
    expectSame('Undo button undoes the list again', await getMd(), 'hello');
    await page.click('#redo-btn');
    await page.keyboard.press('Control+y');
    expectSame('Ctrl+Y redoes', await getMd(), '- hello');
  });

  await check('Undo after a list on an opened note', async () => {
    const t = await openWith('first line\nsecond line');
    await caretIn('first line');
    await cmd('ul');
    await page.keyboard.press('Control+z');
    expectSame('Undo restores the opened note exactly', await saved(t), 'first line\nsecond line');
  });

  await check('Undo after Enter', async () => {
    await freshNote();
    await page.keyboard.type('abc def');
    await page.keyboard.press('Enter');
    await page.keyboard.type('ghi');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    expectSame('Undo of typing and Enter keeps the earlier text', await getMd(), 'abc def');
    await page.keyboard.press('Control+Shift+z');
    await page.keyboard.press('Control+Shift+z');
    expectSame('Redo puts both back', await getMd(), 'abc def  \nghi');
  });

  await check('The undo list is capped', async () => {
    await openWith('x'.repeat(1000000));
    const big = await page.evaluate(() => {
      for (let i = 0; i < 30; i++) { el('wysiwyg-editor').firstChild.append('y'); onEditingInput(); }
      return undoStates.length > 1 && undoStates.reduce((n, st) => n + st.cost, 0) <= UNDO_CHARS;
    });
    expectSame('a long note keeps its undo list within the size cap', big, true);
    await openWith('x');
    const many = await page.evaluate(() => {
      for (let i = 0; i < UNDO_LIMIT + 50; i++) { el('wysiwyg-editor').firstChild.append('y'); onEditingInput(); }
      return undoStates.length;
    });
    expectSame('the undo list keeps at most its step limit', many, await page.evaluate(() => UNDO_LIMIT));
  });

  for (const [label, run, want] of [
    ['Heading 2', () => page.selectOption('#heading-select', 'H2'), 'one\n\n## two\n\nthree\nfour'],
    ['Quote', () => cmd('quote'), 'one\n\n> two\n\nthree\nfour'],
    ['Bullet list', () => cmd('ul'), 'one\n\n- two\n\nthree\nfour'],
    ['Numbered list', () => cmd('ol'), 'one\n\n1. two\n\nthree\nfour'],
    ['Code block', () => cmd('codeblock'), 'one\n\n```\ntwo\n```\n\nthree\nfour'],
    ['Checklist', () => cmd('checklist'), 'one\n\n- [ ] two\n\nthree\nfour'],
  ]) {
    await check(label + ' on a soft-break line', async () => {
      const t = await openWith('one\ntwo\nthree\nfour');
      await caretIn('two', 1);
      await run();
      expectSame(label + ' takes only the caret line', await saved(t), want);
    });
  }

  await check('Stars between spaces stay text', async () => {
    const t = await openWith('a * b * c and 2 * 3 * 4\n\n# end');
    expectSame('shown as typed', await page.evaluate(() => el('wysiwyg-editor').firstElementChild.textContent), 'a * b * c and 2 * 3 * 4');
    await caretIn('a * b', 0);
    await page.keyboard.type('Q');
    expectSame('saved as typed', await saved(t), 'Qa * b * c and 2 * 3 * 4\n\n# end');
  });

  await check('Typed spaces are plain spaces', async () => {
    await freshNote();
    await page.keyboard.type('a ');
    await cmd('bold');
    await page.keyboard.type('bold');
    await cmd('bold');
    await page.keyboard.type(' b  c');
    expectSame('no no-break spaces', await getMd(), 'a **bold** b  c');
  });

  await check('Outdent lifts a nested item', async () => {
    const t = await openWith('- a\n  - b\n- c');
    await caretIn('b');
    await cmd('outdent');
    await page.keyboard.type('Z');
    expectSame('outdent', await saved(t), '- a\n- bZ\n- c');
    await cmd('indent');
    expectSame('indent', await saved(t), '- a\n  - bZ\n- c');
  });

  await check('Enter at the start of a heading', async () => {
    const t = await openWith('# Head');
    await caretIn('Head', 0);
    await page.keyboard.press('Enter');
    await page.keyboard.type('Z');
    expectSame('heading kept, line above', await saved(t), '<br>\n\n# ZHead');
  });

  for (const [label, md, text, want] of [
    ['heading', 'intro\n\n# Head\n\ntext', 'Head', 'intro\n\nHead\n\ntext'],
    ['quote', 'intro\n\n> quote', 'quote', 'intro\n\nquote'],
    ['list', 'intro\n\n- a\n- b', 'a', 'intro\n\na\n\n- b'],
  ]) {
    await check('Backspace at the start of a ' + label, async () => {
      const t = await openWith(md);
      await caretIn(text, 0);
      await page.keyboard.press('Backspace');
      expectSame('Backspace at the start of a ' + label, await saved(t), want);
      expectSame('no styled spans after a ' + label, await page.evaluate(() => el('wysiwyg-editor').querySelectorAll('span').length), 0);
    });
  }

  const focusedId = () => page.evaluate(() => document.activeElement.id || document.activeElement.className);
  await check('Tab in a list and a table', async () => {
    let t = await openWith('- a\n- b');
    await caretIn('b');
    await page.keyboard.press('Tab');
    await page.keyboard.type('Z');
    expectSame('Tab indents', await saved(t), '- a\n  - bZ');
    await page.keyboard.press('Shift+Tab');
    expectSame('Shift+Tab outdents', await saved(t), '- a\n- bZ');
    expectSame('focus stays in the Writer', await focusedId(), 'wysiwyg-editor');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Tab');
    record('C: Escape then Tab leaves a list', await focusedId() !== 'wysiwyg-editor', {});
    await caretIn('a');
    await page.keyboard.press('Tab');
    record('C: Tab on an item that cannot go deeper leaves the editor', await focusedId() !== 'wysiwyg-editor', {});
    t = await openWith('| A | B |\n| --- | --- |\n| 1 | 2 |');
    await caretIn('A');
    await page.keyboard.press('Tab');
    await page.keyboard.type('y');
    expectSame('Tab moves to the next cell', await saved(t), '| A | By |\n| --- | --- |\n| 1 | 2 |');
    await caretIn('2');
    await page.keyboard.press('Tab');
    record('C: Tab from the last cell leaves the table', await focusedId() !== 'wysiwyg-editor', {});
    await caretIn('A');
    await page.keyboard.press('Shift+Tab');
    record('C: Shift+Tab from the first cell leaves the table', await focusedId() !== 'wysiwyg-editor', {});
    expectSame('nothing added to the table', await saved(t), '| A | By |\n| --- | --- |\n| 1 | 2 |');
  });

  const SAMPLES = {
    h: '# H1\n\n## H2\n\n### H3\n\n###### H6\n\ntext',
    nestedlist: '- a\n  - b\n    - c\n  - d\n- e',
    mixedlist: '- a\n  1. x\n  2. y\n- b',
    ol5: '5. five\n6. six\n7. seven',
    ol0: '0. zero\n1. one',
    olparen: '1) a\n2) b',
    star: '* a\n* b\n+ c',
    task: '- [ ] todo\n- [x] done\n  - [ ] sub',
    looseList: '- a\n\n- b\n\n- c',
    listPara: '- a\n\n  second para\n- b',
    quote: '> one\n> two\n>\n> three',
    nestquote: '> a\n>> b\n> c',
    quotelist: '> - a\n> - b',
    callout: '> [!NOTE]\n> hello\n> there',
    calloutT: '> [!TIP] Title here\n> body',
    code: '```\nplain\n```',
    codelang: '```js\nconst a = 1;\n\n\nconst b = 2;\n```',
    codeempty: '```\n```',
    codeind: '    indented code\n    more',
    tilde: '~~~\nx\n~~~',
    inline: 'use `a*b` and `x|y` and ``a`b``',
    table: '| A | B | C |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |\n| x | y | z |',
    tablepipe: '| A | B |\n| --- | --- |\n| a \\| b | `c|d` |',
    tablefmt: '| **A** | [l](http://e.com) |\n| --- | --- |\n| *i* | ~~s~~ |',
    tablenolead: 'A | B\n--- | ---\n1 | 2',
    link: '[x](https://e.com "title") and [y](https://e.com/a_(b)) and <https://auto.com>',
    linkref: '[ref][1]\n\n[1]: https://e.com',
    img: '![alt text](https://e.com/i.png "t") ![](a.png)',
    hr: 'a\n\n---\n\nb\n\n***\n\nc\n\n___\n\nd',
    hr2: 'a\n\n----\n\nb\n\n- - -\n\nc',
    foot: 'text[^1] more[^note]\n\n[^1]: first\n[^note]: second',
    hardbr: 'a  \nb\\\nc\nd',
    blanks: 'a\n\n\n\nb\n\n\n\n\nc',
    trailing: 'a\n\n\n',
    leading: '\n\n\na',
    nofinalnl: 'a',
    finalnl: 'a\n',
    emph: '**b** *i* ~~s~~ ***bi*** **b *bi* b** *i **ib** i* ~~**bs**~~ **~~sb~~**',
    emph2: '_under_ __dunder__ **bold**text a*b*c snake_case_name',
    html: '<div class="x">raw</div>\n\n<b>bold</b> and <span>span</span>\n\n<!-- comment -->',
    htmlbr: 'line<br>next<br/>third',
    esc: '\\*not italic\\* \\# not heading \\[x\\] 1\\. no \\> q \\_u\\_ \\\\ back',
    amp: 'a & b < c > d &amp; &lt;tag&gt; &copy; "q" \'s\'',
    emoji: 'Emoji 😀 👍🏽 ❤️ café naïve 日本語 العربية Ελληνικά',
    rtl: 'שלום עולם\n\n> ציטוט',
    setext: 'Title\n=====\n\nSub\n-----',
    setext2: 'para\n---\nmore',
    hashn: '#nospace\n\n#\n\n####### seven',
    special: 'a * b * c and 2 * 3 * 4 and snake_case and 5 < 6 and $x$ and a~b~c',
    longline: 'word '.repeat(200).trim(),
    tabs: 'a\tb\n\n\tindented',
    nbsp: 'a\u00A0b  double  space   triple',
    trailsp: 'line with trailing space \nnext',
    dollar: 'price $5 and $10 \\$',
    taskinquote: '> - [ ] a\n> - [x] b',
    listcode: '- item\n\n  ```\n  code\n  ```\n- next',
    listnum: '1. a\n1. b\n1. c',
    listnum3: '1. a\n3. b\n2. c',
    para_then_list: 'intro\n- a\n- b\noutro',
    para_then_quote: 'intro\n> q\noutro',
    para_then_head: 'intro\n# H\noutro',
    imglink: '[![alt](i.png)](https://e.com)',
    boldlink: '**[b](https://e.com)** [**b**](https://e.com)',
    codeinlist: '- `a` and **b**\n- [l](u)',
    urlbare: 'see https://example.com/a_b_c and www.x.com',
    frontmatter: '---\ntitle: x\n---\n\nbody',
    mathy: 'a_b_c * d * e',
    deflist: 'Term\n: Definition',
    mark: '==hi== ^sup^ ~sub~ H~2~O',
    cb_in_text: 'The `` ` `` tick',
    empty: '',
    onlyspace: '   ',
  };
  for (const [name, md] of Object.entries(SAMPLES)) {
    await check('round trip ' + name, async () => {
      const t = await openWith(md);
      await caretAtEnd();
      await page.keyboard.type('x');
      await page.keyboard.press('Backspace');
      expectSame('round trip ' + name, await saved(t), md);
    });
  }

  for (const [label, md, text, want] of [
    ['other blocks', 'intro\n\n* a\n* b\n+ c\n\n5. five\n6. six\n\n[r][1]\n\n[1]: https://e.com\n\n~~~\nx\n~~~\n\n***',
      'intro', 'introQ\n\n* a\n* b\n+ c\n\n5. five\n6. six\n\n[r][1]\n\n[1]: https://e.com\n\n~~~\nx\n~~~\n\n***'],
    ['a table with alignment', '| A | B |\n| :-- | --: |\n| 1 | 2 |', '1', '| A | B |\n| :--- | ---: |\n| 1Q | 2 |'],
    ['footnote lines', 'text[^1]\n\n[^1]: first\n\nafter', 'after', 'text[^1]\n\n[^1]: first\n\nafterQ'],
    ['a zero-width space', 'a\u200Bb\n\n# c', 'c', 'a\u200Bb\n\n# cQ'],
    ['the gaps', 'a\n\n\n\n# H\n# I\n\n\nb\n', 'I', 'a\n\n\n\n# H\n# IQ\n\n\nb\n'],
  ]) {
    await check('an edit keeps ' + label, async () => {
      const t = await openWith(md);
      await caretIn(text);
      await page.keyboard.type('Q');
      expectSame('an edit keeps ' + label, await saved(t), want);
    });
  }

  await check('a deleted block takes only itself', async () => {
    const t = await openWith('a\n\n# H\n\nb');
    await page.evaluate(() => {
      el('wysiwyg-editor').querySelector('h1').remove();
      onEditingInput();
    });
    expectSame('a deleted block takes only itself', await saved(t), 'a\n\nb');
  });

  await check('Markdown symbols that cannot pair are saved bare', async () => {
    await freshNote();
    await page.keyboard.type('2 * 3 * 4 and *star');
    expectSame('bare stars', await getMd(), '2 * 3 * 4 and \\*star');
  });

  await check('An emptied note stays empty', async () => {
    let t = await openWith('');
    await caretAtEnd();
    await page.keyboard.type('x');
    await page.keyboard.press('Backspace');
    expectSame('emptied note', await saved(t), '');
    t = await openWith('```\ncode\n```');
    const box = await page.locator('#wysiwyg-editor').boundingBox();
    await page.mouse.click(box.x + 30, box.y + box.height - 10);
    await page.keyboard.type('x');
    await page.keyboard.press('Backspace');
    expectSame('nothing added under a code block', await saved(t), '```\ncode\n```');
  });

  await check('Mode switch keeps caret, focus and undo', async () => {
    const t = await openWith('one\n\ntwo\n\nthree');
    await caretIn('two', 1);
    await page.keyboard.type('M');
    await toRaw();
    expectSame('focus in the Markdown view', await page.evaluate(() => document.activeElement.id), 'raw-textarea');
    expectSame('caret at the same place in the Markdown', await page.evaluate(() => el('raw-textarea').selectionStart), 7);
    await toWriter();
    expectSame('focus back in the Writer', await page.evaluate(() => document.activeElement.id), 'wysiwyg-editor');
    await page.keyboard.type('Q');
    expectSame('typing lands at the caret', await saved(t), 'one\n\ntMQwo\n\nthree');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    expectSame('undo reaches back past the switch', await saved(t), 'one\n\ntwo\n\nthree');
  });

  await check('Enter in a table cell moves down', async () => {
    const t = await openWith('| A |\n| --- |\n| 1 |\n| 2 |');
    await caretIn('1');
    await page.keyboard.type('x');
    await page.keyboard.press('Enter');
    await page.keyboard.type('y');
    expectSame('Enter moves to the cell below', await saved(t), '| A |\n| --- |\n| 1x |\n| 2y |');
  });

  await check('Lines pasted into a heading are joined', async () => {
    const t = await openWith('# Head');
    await caretIn('Head');
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/plain', 'l1\nl2');
      el('wysiwyg-editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    expectSame('shown on one line', await page.evaluate(() => el('wysiwyg-editor').querySelectorAll('h1 br').length), 0);
    expectSame('saved on one line', await saved(t), '# Headl1 l2');
  });

  await check('A picture description with brackets survives', async () => {
    await freshNote();
    await clickAndAnswer('image', ['https://example.com/p.png', 'a "pic" [x]']);
    const md = await getMd();
    expectSame('description escaped', md, '![a "pic" \\[x\\]](https://example.com/p.png)');
    await rebuild();
    expectSame('still a picture after reopening', await getMd(), md);
  });

  await check('Backspace in a checklist leaves one box', async () => {
    const t = await openWith('- [ ] a\n- [ ] b');
    await caretIn('b');
    await page.keyboard.press('Home');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('Z');
    expectSame('one box per item', await page.evaluate(() => Array.from(el('wysiwyg-editor').querySelectorAll('li'), (li) => li.querySelectorAll('input').length).join()), '1');
    expectSame('saved', await saved(t), '- [ ] aZ b');
  });

  await check('Deleting a rule joins the paragraphs as reopening does', async () => {
    const t = await openWith('a\n\n---\n\nb');
    await caretIn('b', 0);
    await page.keyboard.press('Backspace');
    expectSame('one paragraph on screen', await page.evaluate(() => el('wysiwyg-editor').querySelectorAll(':scope > p').length), 1);
    expectSame('saved', await saved(t), 'a\n\nb');
  });

  await check('A line typed under a heading joins the paragraph below as reopening does', async () => {
    const t = await openWith('# Head\n\ntext');
    await caretIn('Head');
    await page.keyboard.press('Enter');
    await page.keyboard.type('body');
    expectSame('no extra blank line', await saved(t), '# Head\n\nbody\n\ntext');
  });

  await check('A typed row of pipes stays in its paragraph', async () => {
    await freshNote();
    await page.keyboard.type('a');
    await page.keyboard.press('Enter');
    await page.keyboard.type('| a | b |');
    await page.keyboard.press('Enter');
    await page.keyboard.type('c');
    await rebuild();
    expectSame('one paragraph after reopening', await page.evaluate(() => el('wysiwyg-editor').querySelectorAll(':scope > p').length), 1);
  });

  await check('Escapes from other tools are read and kept', async () => {
    const t = await openWith('\\_u\\_ and \\$5 and &amp;');
    expectSame('shown without backslashes', await page.evaluate(() => el('wysiwyg-editor').textContent), '_u_ and $5 and &');
    await caretIn('_u_', 0);
    await page.keyboard.type('Q');
    expectSame('no doubled backslashes', await saved(t), 'Q_u\\_ and $5 and &');
  });

  await check('Bold in a heading and leaving code at a line end', async () => {
    const t = await openWith('# Head');
    await selectSubstring('Head');
    await cmd('bold');
    expectSame('bold in a heading', await saved(t), '# **Head**');
    await freshNote();
    await page.keyboard.type('a ');
    await cmd('code');
    await page.keyboard.type('x');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.type('y');
    expectSame('right arrow leaves the code', await getMd(), 'a `x`y');
  });

  const RGBA = `(c) => {
    const n = c.match(/[\\d.]+/g).map(Number);
    if (c.startsWith('color(')) return [n[0] * 255, n[1] * 255, n[2] * 255, n.length > 3 ? n[3] : 1];
    return [n[0], n[1], n[2], n.length > 3 ? n[3] : 1];
  }`;
  const contrast = (a, b) => page.evaluate(([a, b, RGBA]) => {
    const rgb = eval(RGBA);
    const lum = (c) => rgb(c).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((n, v, i) => i < 3 ? n + v * [0.2126, 0.7152, 0.0722][i] : n, 0);
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  }, [a, b, RGBA]);
  const styleOf = (selector, prop) => page.evaluate(([s, p]) => getComputedStyle(document.querySelector(s))[p], [selector, prop]);
  const setTheme = (theme) => page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);

  await check('The note list works from the keyboard', async () => {
    const a = await openWith('first');
    const b = await openWith('findme' + run);
    await page.evaluate(() => loadNotes());
    const pin = await page.evaluate((t) => document.querySelector('.note-list-item[data-title="' + t + '"] .note-pin-btn').getAttribute('aria-label'), a);
    expectSame('a pin button is named for its note', pin, 'Pin ' + a);
    await page.focus('.note-list-item[data-title="' + b + '"] .note-list-open');
    await page.keyboard.press('ArrowDown');
    const focusedTitle = await page.evaluate(() => document.activeElement.closest('.note-list-item').dataset.title);
    await page.keyboard.press('Enter');
    await page.waitForFunction((t) => currentTitle === t, focusedTitle);
    expectSame('Enter on a note opens it', await page.evaluate(() => currentTitle), focusedTitle);
    expectSame('focus stays on that note after it opens', await page.evaluate(() => { const a = document.activeElement; return a.id === 'wysiwyg-editor' ? 'editor' : a.closest('.note-list-item') && a.closest('.note-list-item').dataset.title; }), focusedTitle);
    expectSame('the open note is marked current', await page.evaluate(() => document.querySelector('.note-list-item.active .note-list-open').getAttribute('aria-current')), 'true');
    await page.focus('.note-list-item[data-title="' + a + '"] .note-pin-btn');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.note-list-item[data-title="' + a + '"] .note-pin-btn[aria-pressed="true"]');
    expectSame('focus stays on a pin after pinning', await page.evaluate((t) => document.activeElement.matches('.note-list-item[data-title="' + t + '"] .note-pin-btn'), a), true);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.note-list-item[data-title="' + a + '"] .note-pin-btn[aria-pressed="false"]');
    await page.fill('#search-box', 'findme' + run);
    await page.waitForSelector('#search-popup:not([hidden]) .result-item');
    expectSame('a search result is a button', await page.evaluate(() => document.querySelector('#search-popup .result-item').tagName), 'BUTTON');
    await page.keyboard.press('ArrowDown');
    expectSame('Down moves into the results', await page.evaluate(() => document.activeElement.classList.contains('result-item')), true);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('search-popup').hidden);
    expectSame('Enter on a result opens it', await page.evaluate(() => currentTitle), b);
    expectSame('focus moves into the opened note', await focusedId(), 'wysiwyg-editor');
    await page.fill('#search-box', '');
  });

  await check('Search pops up over the list, titles first, and comes back', async () => {
    const word = 'zebra' + run;
    const named = 'Zebra' + run + ' notes';
    const mentions = await openWith('A line about ' + word + ' here.');
    await page.evaluate(async (t) => {
      await api('/notes', { method: 'POST', body: JSON.stringify({ title: t, content: 'plain' }) });
      await loadNotes();
    }, named);
    const listed = await page.evaluate(() => document.querySelectorAll('#note-list .note-list-item').length);
    await page.fill('#search-box', word);
    await page.waitForFunction(() => document.querySelectorAll('#search-popup:not([hidden]) .result-item').length === 2);
    const order = await page.evaluate(() => Array.from(document.getElementById('search-popup').children, (n) => n.classList.contains('result-rule') ? '---' : n.textContent));
    expectSame('title match, then a line, then a text match', JSON.stringify(order), JSON.stringify([named, '---', mentions]));
    expectSame('the note list stays as it was', await page.evaluate(() => document.querySelectorAll('#note-list .note-list-item').length), listed);
    const box = await page.evaluate(() => { const r = el('search-box').getBoundingClientRect(); const q = el('search-popup').getBoundingClientRect(); return q.top >= r.bottom; });
    expectSame('the results open below the box', box, true);
    await page.click('#search-popup .result-item:last-child');
    await page.waitForFunction(() => document.getElementById('search-popup').hidden);
    expectSame('a click opens the note', await page.evaluate(() => currentTitle), mentions);
    expectSame('the words stay in the box', await page.inputValue('#search-box'), word);
    await page.click('#search-box');
    await page.waitForSelector('#search-popup:not([hidden]) .result-item');
    expectSame('clicking the box brings the results back', await page.evaluate(() => document.querySelectorAll('#search-popup .result-item').length), 2);
    await page.keyboard.press('Escape');
    expectSame('Escape closes them', await page.evaluate(() => document.getElementById('search-popup').hidden), true);
    await page.click('#search-box');
    await page.waitForSelector('#search-popup:not([hidden])');
    await page.click('#wysiwyg-editor');
    expectSame('a click elsewhere closes them', await page.evaluate(() => document.getElementById('search-popup').hidden), true);
    await page.fill('#search-box', 'nothing' + run + 'matches');
    await page.waitForSelector('#search-popup:not([hidden]) .result-none');
    await page.fill('#search-box', '');
    await page.waitForFunction(() => document.getElementById('search-popup').hidden);
  });

  await check('Arrowing through Text style applies nothing', async () => {
    const t = await openWith('line');
    await caretIn('line');
    await page.focus('#heading-select');
    await page.keyboard.press('ArrowDown');
    expectSame('focus stays on the list while arrowing', await focusedId(), 'heading-select');
    expectSame('nothing applied by an arrow', await getMd(), 'line');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    expectSame('Enter applies the choice', await saved(t), '## line');
    const u = await openWith('plain');
    await caretIn('plain');
    await page.focus('#heading-select');
    await page.keyboard.press('h');
    expectSame('focus stays on the list after a typed letter', await focusedId(), 'heading-select');
    expectSame('nothing applied by a typed letter', await saved(u), 'plain');
    await page.evaluate(() => el('heading-select').blur());
  });

  await check('Untouched paragraphs in a run keep their text', async () => {
    const md = 'First para with 2 \\* 3 ...\n\nSecond line with a\\\nbackslash break and trailing   \n\n\nThird';
    let t = await openWith(md);
    await caretIn('Third');
    await page.keyboard.type('!');
    expectSame('an edit to the last paragraph keeps the others', await saved(t), md + '!');
    t = await openWith(md);
    await caretIn('First para');
    await page.keyboard.type('!');
    expectSame('an edit to the first paragraph keeps the others', await saved(t), md.replace('First para', 'First para!').replace('2 \\* 3', '2 * 3'));
    t = await openWith('* a\n* b\n* c');
    await caretIn('b');
    await page.keyboard.type('!');
    expectSame('an edited list item keeps its neighbours and its bullet', await saved(t), '* a\n* b!\n* c');
    t = await openWith('5. five\n6. six\n7. seven');
    await caretIn('six');
    await page.keyboard.type('!');
    expectSame('an edited numbered item keeps its number', await saved(t), '5. five\n6. six!\n7. seven');
    t = await openWith('* a \\* x\n* b\n* c \\* y');
    await caretIn('b', 1);
    await page.keyboard.press('Enter');
    await page.keyboard.type('new');
    expectSame('an added item takes its neighbours\' bullet', await saved(t), '* a \\* x\n* b\n* new\n* c \\* y');
  });

  await check('Undo after a Markdown edit keeps that edit', async () => {
    const t = await openWith('* one\n* two');
    await caretIn('two');
    await toRaw();
    await page.evaluate(() => {
      el('raw-textarea').value = '- one\n- two';
      el('raw-textarea').dispatchEvent(new Event('input', { bubbles: true }));
    });
    await toWriter();
    await caretIn('two');
    await page.keyboard.type('!');
    await page.keyboard.press('Control+z');
    expectSame('the Markdown edit survives an undo', await saved(t), '- one\n- two');
  });

  await check('A clashing title does not stop the text being saved', async () => {
    const other = await openWith('other');
    const t = await openWith('a body');
    await caretIn('a body');
    await page.keyboard.type('!');
    await page.fill('#title-input', other);
    await page.evaluate(() => el('title-input').dispatchEvent(new Event('input')));
    expectSame('the text is saved under the old title', await saved(t), 'a body!');
    expectSame('the clash shows under the title', await page.evaluate(() => !el('title-error').hidden && el('title-error').textContent.includes('Another note')), true);
    await caretIn('a body!');
    await page.keyboard.type('?');
    expectSame('later text is still saved', await saved(t), 'a body!?');
    expectSame('the clash stays shown until put right', await page.evaluate(() => !el('title-error').hidden), true);
    await page.fill('#title-input', t + ' renamed');
    await page.evaluate(() => el('title-input').dispatchEvent(new Event('input')));
    expectSame('a free title is taken', await saved(t + ' renamed'), 'a body!?');
    expectSame('the clash goes once put right', await page.evaluate(() => el('title-error').hidden), true);
  });

  await check('Closing the tab during a rename never writes over another note', async () => {
    const other = await openWith('TARGET BODY');
    const t = await openWith('going');
    let release;
    const gate = new Promise((r) => { release = r; });
    await page.route('**/api/notes/**', async (route) => {
      if (route.request().method() === 'PUT' && (route.request().postData() || '').includes('new_title')) await gate;
      await route.continue().catch(() => {});
    });
    const last = page.waitForEvent('request', {
      predicate: (r) => r.method() === 'PUT' && r.url().includes('/api/notes/') && (r.postData() || '').includes('going!'),
      timeout: 5000,
    }).then((r) => ({ url: r.url(), body: JSON.parse(r.postData()) }), () => null);
    await page.fill('#title-input', other);
    await page.evaluate(() => { saveNote(); });
    await page.waitForFunction(() => renameInFlight !== null);
    await caretIn('going');
    await page.keyboard.type('!');
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    const sent = await last;
    release();
    await page.waitForFunction(() => renameInFlight === null);
    await page.unroute('**/api/notes/**');
    expectSame('the last text goes to the confirmed title', sent && sent.url.endsWith(encodeURIComponent(t)), true);
    expectSame('the rename rides along with it', sent && sent.body.new_title, other);
    expectSame('the other note keeps its text', await saved(other), 'TARGET BODY');
  });

  await check('Menus hand focus back and close when left', async () => {
    await openWith('menu note');
    await page.click('#note-menu-btn');
    await page.focus('#note-menu .export-menu-item');
    await page.keyboard.press('Escape');
    expectSame('Escape returns focus to the menu button', await focusedId(), 'note-menu-btn');
    await page.click('#note-menu-btn');
    expectSame('the menu is open again', await page.evaluate(() => el('note-menu').hidden), false);
    await page.focus('#delete-btn');
    await page.keyboard.press('Tab');
    expectSame('tabbing out closes the menu', await page.evaluate(() => el('note-menu').hidden), true);
  });

  await check('Controls say their state', async () => {
    await openWith('state note');
    expectSame('Writer is pressed', await page.getAttribute('#mode-wysiwyg', 'aria-pressed'), 'true');
    await toRaw();
    expectSame('Markdown is pressed', await page.getAttribute('#mode-raw', 'aria-pressed'), 'true');
    expectSame('Writer is not pressed', await page.getAttribute('#mode-wysiwyg', 'aria-pressed'), 'false');
    await toWriter();
    expectSame('the sidebar button says it is open', await page.getAttribute('#menu-toggle-btn', 'aria-expanded'), 'true');
    expectSame('no menu roles without menu keys', await page.evaluate(() => document.querySelectorAll('[role=menu], [role=menuitem], [aria-haspopup]').length), 0);
  });

  await check('Boxes to type in have a visible edge', async () => {
    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      const edge = await styleOf('#search-box', 'borderTopColor');
      expectSame('search box edge against its fill, ' + theme, await contrast(edge, await styleOf('#search-box', 'backgroundColor')) >= 3, true);
      expectSame('search box edge against the card, ' + theme, await contrast(edge, await styleOf('.sidebar', 'backgroundColor')) >= 3, true);
      expectSame('list edge against the bar, ' + theme, await contrast(await styleOf('#heading-select', 'borderTopColor'), await styleOf('#format-bar', 'backgroundColor')) >= 3, true);
    }
    await setTheme('light');
  });

  await check('A Caution callout is not red', async () => {
    await openWith('> [!CAUTION]\n> careful');
    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      const tone = await styleOf('.md-alert-caution .md-alert-title', 'color');
      const danger = await page.evaluate(() => { const p = document.createElement('p'); p.className = 'error'; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; });
      expectSame('caution is not the failure colour, ' + theme, tone !== danger, true);
      const box = await page.evaluate((RGBA) => {
        const rgba = eval(RGBA);
        const card = rgba(getComputedStyle(document.querySelector('.editor-pane')).backgroundColor);
        const tint = rgba(getComputedStyle(document.querySelector('.md-alert-caution')).backgroundColor);
        return 'rgb(' + [0, 1, 2].map((i) => Math.round(tint[i] * tint[3] + card[i] * (1 - tint[3]))).join(',') + ')';
      }, RGBA);
      expectSame('caution title reads on its box, ' + theme, await contrast(tone, box) >= 4.5, true);
    }
    await setTheme('light');
  });

  await check('With reduced motion a save still shows', async () => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const t = await openWith('still');
    await caretIn('still');
    await page.keyboard.type('!');
    await saved(t);
    expectSame('the edge shows without moving', await page.evaluate(() => getComputedStyle(document.querySelector('.editor-pane')).boxShadow.includes('inset')), true);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    expectSame('a screen reader hears Saved', await page.evaluate(() => { const s = document.getElementById('save-status'); return s.getAttribute('role') + ' ' + s.textContent; }), 'status Saved');
    await page.keyboard.type('?');
    expectSame('typing clears the spoken status', await page.evaluate(() => document.getElementById('save-status').textContent), '');
  });

  await check('Uploads can be hidden where there is no server', async () => {
    expectSame('upload commands carry the mark', await page.evaluate(() => ['upload', 'attach'].every((c) => document.querySelector('.more-panel [data-cmd="' + c + '"]').hasAttribute('data-demo-hide'))), true);
  });

  await check('Escape closes a hover label', async () => {
    await page.hover('#undo-btn');
    await page.waitForSelector('.hover-label');
    await page.keyboard.press('Escape');
    expectSame('the label is gone', await page.evaluate(() => !document.querySelector('.hover-label')), true);
  });

  await check('On a phone the toolbars stay in view in a long note', async () => {
    const inView = () => page.evaluate(() => {
      const bar = document.getElementById('format-bar').getBoundingClientRect();
      const bold = document.querySelector('#format-bar [data-cmd="bold"]').getBoundingClientRect();
      return window.scrollY === 0 && bar.top >= 0 && bold.bottom <= window.visualViewport.height;
    });
    await page.setViewportSize({ width: 375, height: 812 });
    try {
      await page.evaluate(() => setSidebarOpen(false));
      await openWith(Array.from({ length: 120 }, (_, i) => 'Paragraph ' + i + ' of a long note.').join('\n\n'));
      await caretIn('Paragraph 119', 5);
      await page.keyboard.type(' end');
      expectSame('toolbars in view at the end of the note', await inView(), true);
      await page.evaluate(() => {
        Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => 420 });
        window.visualViewport.dispatchEvent(new Event('resize'));
      });
      expectSame('the page shrinks to the part above the keyboard', await page.evaluate(() => document.body.getBoundingClientRect().height), 420);
      await caretIn('Paragraph 118', 5);
      await page.keyboard.type(' more');
      expectSame('toolbars in view with a keyboard open', await inView(), true);
      const before = await page.evaluate(() => el('wysiwyg-editor').querySelectorAll('b, strong').length);
      await page.click('#format-bar [data-cmd="bold"]');
      await page.keyboard.type('bold');
      expectSame('bold works without scrolling up', await page.evaluate(() => el('wysiwyg-editor').querySelectorAll('b, strong').length), before + 1);
    } finally {
      await page.evaluate(() => flushPendingSave());
      await page.evaluate(() => {
        delete window.visualViewport.height;
        window.visualViewport.dispatchEvent(new Event('resize'));
      });
      await page.setViewportSize({ width: 1400, height: 900 });
    }
  });

  } finally {
    const left = await page.evaluate(async (keep) => {
      for (const n of await apiJson('/notes')) {
        if (!keep.includes(n.title)) await api('/notes/' + encodeURIComponent(n.title), { method: 'DELETE' });
      }
      return (await apiJson('/notes')).filter((n) => !keep.includes(n.title)).length;
    }, Array.from(existing));
    record('the suite deletes every note it made', left === 0, { left });
  }

  console.log('=====================================');
  console.log('TOTAL PASS: ' + passCount + '   FAIL: ' + failures.length);
  process.exitCode = failures.length ? 1 : 0;
  if (failures.length) {
    console.log('FAILED CASES:');
    for (const f of failures) console.log(JSON.stringify(f, null, 1));
  }
  await browser.close();
  running.stop();
})().catch(e => { console.error(e); process.exit(1); });
