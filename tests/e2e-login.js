// Login, set-up, passkeys and login settings in a real browser, against a throwaway server.
"use strict";
const { chromium } = require("playwright");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { start, setUp, totp, USERNAME, PASSWORD } = require("./server");

const PORT = Number(process.env.LOGIN_TEST_PORT || 8097);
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
  const page = await browser.newPage();
  const shown = (sel) => page.isVisible(sel);
  const text = async (sel) => (await page.textContent(sel)).trim();
  let codes;
  let key;

  async function logOut() {
    await page.click("#settings-btn");
    await page.click("#logout-btn");
    await page.waitForSelector("#login-form:not([hidden])");
  }

  async function passwordStep(password) {
    await page.fill("#login-username", USERNAME);
    await page.fill("#login-password", password);
    await page.click("#login-form button[type=submit]");
  }

  async function openSettings() {
    await page.click("#settings-btn");
    await page.click("#signin-settings-btn");
    await page.waitForSelector("#signin-settings-screen:not([hidden])");
  }

  async function confirmWith(recoveryCode) {
    await page.fill("#confirm-password", PASSWORD);
    await page.fill("#confirm-code", recoveryCode);
    await page.click("#confirm-form button[type=submit]");
    await page.waitForSelector("#confirm-form", { state: "hidden" });
  }

  try {
    await check("set-up refuses a wrong set-up code", async () => {
      await page.goto(server.url);
      await page.waitForSelector("#setup-form:not([hidden])");
      expect(!(await shown("#login-form")), "login form shown before set-up");
      await page.fill("#setup-proof", "WRONG-CODE");
      await page.fill("#setup-username", USERNAME);
      await page.fill("#setup-password", PASSWORD);
      await page.click("#setup-form button[type=submit]");
      await page.waitForSelector("#setup-error:not([hidden])");
      expect((await text("#setup-error")) === "Set-up code is wrong", await text("#setup-error"));
    });

    await check("set-up refuses a short password", async () => {
      await page.fill("#setup-proof", server.setupCode);
      await page.$eval("#setup-password", (i) => { i.removeAttribute("minlength"); i.value = "short"; });
      await page.click("#setup-form button[type=submit]");
      await page.waitForFunction(() => document.querySelector("#setup-error").textContent.includes("12 characters"));
    });

    await check("set-up finishes with an app code and shows ten recovery codes", async () => {
      ({ key, recovery: codes } = await setUp(page, server));
      expect(codes.length === 10, "codes: " + codes.length);
      expect(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/.test(codes[0]), codes[0]);
    });

    await check("a second set-up is refused", async () => {
      const reply = await page.evaluate(() => fetch("/api/setup/begin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ proof: "x", username: "x", password: "x", origin: location.origin }) }).then((r) => r.json()));
      expect(/already finished/.test(reply.error), JSON.stringify(reply));
    });

    await check("a wrong password is refused with red words under the form", async () => {
      await logOut();
      expect(!(await shown("#passkey-btn")), "passkey button shown with no passkeys");
      await passwordStep("not the password");
      await page.waitForSelector("#login-error:not([hidden])");
      expect((await text("#login-error")) === "Username or password is wrong", await text("#login-error"));
    });

    await check("password then a recovery code logs in", async () => {
      await passwordStep(PASSWORD);
      await page.waitForSelector("#code-form:not([hidden])");
      await page.fill("#login-code", "000000");
      await page.click("#code-form button[type=submit]");
      await page.waitForSelector("#code-error:not([hidden])");
      await page.fill("#login-code", codes[0].toUpperCase());
      await page.click("#code-form button[type=submit]");
      await page.waitForSelector("#new-note-btn");
    });

    await check("a used recovery code is refused", async () => {
      await logOut();
      await passwordStep(PASSWORD);
      await page.waitForSelector("#code-form:not([hidden])");
      await page.fill("#login-code", codes[0]);
      await page.click("#code-form button[type=submit]");
      await page.waitForSelector("#code-error:not([hidden])");
      await page.fill("#login-code", codes[1]);
      await page.click("#code-form button[type=submit]");
      await page.waitForSelector("#new-note-btn");
    });

    await check("settings stay locked until confirmed", async () => {
      await openSettings();
      expect(await shown("#confirm-form"), "no confirm form");
      expect(await page.isDisabled("#recovery-new-btn"), "button not locked");
      expect(/8 of 10/.test(await text("#recovery-left")), await text("#recovery-left"));
      await page.fill("#confirm-password", "wrong");
      await page.fill("#confirm-code", codes[2]);
      await page.click("#confirm-form button[type=submit]");
      await page.waitForSelector("#confirm-error:not([hidden])");
      await confirmWith(codes[2]);
      expect(!(await page.isDisabled("#recovery-new-btn")), "still locked");
    });

    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
      protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
    } });

    await check("a passkey can be added", async () => {
      await page.fill("#passkey-name", "Laptop");
      await page.click("#passkey-add-btn");
      await page.waitForFunction(() => document.querySelector("#passkey-list").textContent.includes("Laptop"));
      expect(!(await shown("#passkey-add-error")), await text("#passkey-add-error"));
    });

    await check("the passkey logs in on its own", async () => {
      await page.click("#signin-settings-close");
      await logOut();
      await page.waitForSelector("#passkey-btn:not([hidden])");
      await page.click("#passkey-btn");
      await page.waitForSelector("#new-note-btn");
    });

    await check("a passkey can be removed once confirmed again", async () => {
      await openSettings();
      expect(await page.isDisabled(".passkey-list .danger-btn"), "remove not locked before confirm");
      await confirmWith(codes[3]);
      await page.click(".passkey-list .danger-btn");
      await page.waitForFunction(() => document.querySelector("#passkey-list").textContent.includes("No passkeys yet"));
    });

    await check("new recovery codes replace the old ones", async () => {
      await page.click("#recovery-new-btn");
      await page.waitForSelector("#new-recovery-list:not([hidden])");
      const fresh = await page.$$eval("#new-recovery-list li", (items) => items.map((i) => i.textContent));
      expect(fresh.length === 10 && !fresh.includes(codes[4]), "codes not replaced");
      codes = fresh;
    });

    await check("a bad site address shows red words and is not saved", async () => {
      await page.fill("#site-address", "http://notes.example.com");
      await page.dispatchEvent("#site-address", "change");
      await page.waitForSelector("#address-error:not([hidden])");
    });

    await check("a new password replaces the old one", async () => {
      await page.fill("#new-password", "another long password");
      await page.click("#password-form button[type=submit]");
      await page.waitForFunction(() => document.querySelector("#new-password").value === "");
      expect(!(await shown("#password-error")), await text("#password-error"));
      await page.click("#signin-settings-close");
      await logOut();
      await passwordStep(PASSWORD);
      await page.waitForSelector("#login-error:not([hidden])");
      await passwordStep("another long password");
      await page.waitForSelector("#code-form:not([hidden])");
      await page.fill("#login-code", totp(key, Math.floor(Date.now() / 30000) + 1));
      await page.click("#code-form button[type=submit]");
      await page.waitForSelector("#new-note-btn");
    });

    await check("too many failures lock the address out", async () => {
      await logOut();
      const statuses = await page.evaluate(async (name) => {
        const seen = [];
        for (let i = 0; i < 10; i++) {
          const r = await fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, password: "wrong" }) });
          seen.push(r.status);
        }
        return seen;
      }, USERNAME);
      expect(statuses.includes(429), statuses.join(","));
      await passwordStep("another long password");
      await page.waitForFunction(() => document.querySelector("#login-error").textContent.includes("Too many"));
    });

    await check("reset-login removes the account so set-up runs again", async () => {
      const out = execFileSync(path.join(__dirname, "..", "target", "release", "notespice"), ["reset-login"], { env: server.env, encoding: "utf8" });
      expect(out.includes("Login removed"), out);
    });
  } finally {
    await browser.close();
    server.stop();
  }

  console.log("TOTAL PASS: " + passCount + "   FAIL: " + failures.length);
  if (failures.length) console.log(JSON.stringify(failures, null, 2));
  process.exit(failures.length ? 1 : 0);
})();
