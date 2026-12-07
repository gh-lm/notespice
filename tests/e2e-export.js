// Export with password in a real browser, against a throwaway server.
"use strict";
const { chromium } = require("playwright");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { start, setUp } = require("./server");

const PORT = Number(process.env.EXPORT_TEST_PORT || 8096);
const TITLE = "Secret garden plans";
let passCount = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passCount++;
  } catch (err) {
    failures.push({ name, error: String(err && err.stack || err) });
  }
}

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

(async () => {
  const server = await start(PORT);
  const browser = await chromium.launch();
  const page = await browser.newPage({ acceptDownloads: true });
  const text = async (sel) => (await page.textContent(sel)).trim();

  async function openScreen() {
    await page.click("#settings-btn");
    await page.click("#locked-export-btn");
    await page.waitForSelector("#locked-export-screen:not([hidden])");
  }

  async function fillAndSend(password, repeat) {
    await page.fill("#locked-export-password", password);
    await page.fill("#locked-export-repeat", repeat);
    await page.click("#locked-export-form button[type=submit]");
  }

  try {
    await setUp(page, server);
    await page.evaluate(async (title) => {
      await fetch("/api/notes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, content: "Plant beans" }) });
    }, TITLE);

    await check("after an update the browser fetches the new app files", async () => {
      for (const path of ["/", "/app.js", "/style.css", "/sw.js"]) {
        const r = await fetch(`http://127.0.0.1:${PORT}${path}`);
        expect(r.headers.get("cache-control") === "no-cache", `${path}: ${r.headers.get("cache-control")}`);
      }
    });

    await check("the passwords must match", async () => {
      await openScreen();
      await fillAndSend("a long export password", "a different password");
      await page.waitForSelector("#locked-export-error:not([hidden])");
      expect((await text("#locked-export-error")) === "The passwords do not match", await text("#locked-export-error"));
    });

    await check("a short password is refused under the box", async () => {
      await fillAndSend("short", "short");
      await page.waitForFunction(() => document.querySelector("#locked-export-error").textContent === "Use at least 12 characters");
    });

    await check("the server refuses a short password", async () => {
      const reply = await page.evaluate(async () => {
        const r = await fetch("/api/export-locked", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "short" }) });
        return { status: r.status, body: await r.json() };
      });
      expect(reply.status === 400 && reply.body.error === "Use at least 12 characters", JSON.stringify(reply));
    });

    await check("a locked export downloads with the titles hidden", async () => {
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        fillAndSend("a long export password", "a long export password"),
      ]);
      expect(/^\d{4}-\d{2}-\d{2}_notes-locked\.zip$/.test(download.suggestedFilename()), download.suggestedFilename());
      const file = await download.path();
      const listing = execFileSync("unzip", ["-l", file], { encoding: "utf8" });
      expect(/_notes\.zip/.test(listing) && !listing.includes(".md"), listing);
      expect(!fs.readFileSync(file).includes(Buffer.from(TITLE)), "note title readable in the file");
      await page.waitForSelector("#app-screen:not([hidden])");
      expect((await page.inputValue("#locked-export-password")) === "", "password left in the box");
    });

    await check("a locked export cannot be imported without opening it first", async () => {
      const reply = await page.evaluate(async () => {
        const r = await fetch("/api/export-locked", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "a long export password" }) });
        const form = new FormData();
        form.append("file", new File([await r.blob()], "locked.zip"));
        const back = await fetch("/api/import", { method: "POST", body: form });
        return { status: back.status, body: await back.json() };
      });
      expect(reply.status === 400 && reply.body.error.includes("password"), JSON.stringify(reply));
    });

    await check("an ended session goes to login and clears the passwords", async () => {
      await openScreen();
      await page.fill("#locked-export-password", "a long export password");
      await page.fill("#locked-export-repeat", "a long export password");
      await page.evaluate(() => fetch("/api/logout", { method: "POST" }));
      await page.click("#locked-export-form button[type=submit]");
      await page.waitForSelector("#login-screen:not([hidden])");
      expect((await page.inputValue("#locked-export-password")) === "", "password left in the box");
      expect((await page.inputValue("#locked-export-repeat")) === "", "repeat left in the box");
    });

    await check("logged out, the locked export is refused", async () => {
      const status = await browser.newPage().then(async (other) => {
        await other.goto(server.url);
        const s = await other.evaluate(async () => (await fetch("/api/export-locked", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "a long export password" }) })).status);
        await other.close();
        return s;
      });
      expect(status === 401, String(status));
    });
  } finally {
    await browser.close();
    server.stop();
  }

  console.log("TOTAL PASS: " + passCount + "   FAIL: " + failures.length);
  if (failures.length) console.log(JSON.stringify(failures, null, 2));
  process.exit(failures.length ? 1 : 0);
})();
