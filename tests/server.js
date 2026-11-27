// Starts a throwaway Notespice server for the browser suites and finishes its set-up.
"use strict";
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const BINARY = process.env.NOTESPICE_BIN || path.join(ROOT, "target", "release", "notespice");
const USERNAME = "john";
const PASSWORD = "a long test password";

function base32Decode(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of text.replace(/[^A-Z2-7]/g, "")) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function totp(key, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = crypto.createHmac("sha1", base32Decode(key)).update(counter).digest();
  const offset = hash[hash.length - 1] & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, "0");
}

function start(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notespice-test-"));
  const env = {
    ...process.env,
    NOTES_DIR: path.join(dir, "notes"),
    NOTES_DATA_DIR: path.join(dir, "data"),
    NOTES_PORT: String(port),
    NOTES_INSECURE_COOKIES: "true",
    RUST_LOG: "warn",
    NO_COLOR: "1",
  };
  delete env.NOTES_PASSWORD;
  fs.mkdirSync(env.NOTES_DIR);
  fs.mkdirSync(env.NOTES_DATA_DIR);
  const proc = spawn(BINARY, [], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  process.on("exit", () => stop(proc, dir));
  return new Promise((resolve, reject) => {
    let log = "";
    const onData = (chunk) => {
      log += chunk;
      const m = log.match(/set-up code: ([A-Z2-7-]+)/);
      if (m) resolve({ proc, dir, env, url: `http://localhost:${port}/`, setupCode: m[1], stop: () => stop(proc, dir) });
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("exit", (code) => reject(new Error(`server stopped (${code}): ${log}`)));
  });
}

function stop(proc, dir) {
  proc.removeAllListeners("exit");
  proc.kill();
  fs.rmSync(dir, { recursive: true, force: true });
}

async function setUp(page, server) {
  await page.goto(server.url);
  await page.waitForSelector("#setup-form:not([hidden])");
  await page.fill("#setup-proof", server.setupCode);
  await page.fill("#setup-username", USERNAME);
  await page.fill("#setup-password", PASSWORD);
  await page.click("#setup-form button[type=submit]");
  await page.waitForSelector("#setup-code-form:not([hidden])");
  const key = (await page.textContent("#setup-key")).trim();
  await page.fill("#setup-code", totp(key, Math.floor(Date.now() / 30000)));
  await page.click("#setup-code-form button[type=submit]");
  await page.waitForSelector("#recovery-step:not([hidden])");
  const recovery = await page.$$eval("#recovery-list li", (items) => items.map((i) => i.textContent));
  await page.click("#recovery-done-btn");
  await page.waitForSelector("#new-note-btn");
  return { key, recovery };
}

module.exports = { start, setUp, totp, USERNAME, PASSWORD };
