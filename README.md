<p align="center">
  <img src="docs/images/banner.png" alt="Notespice" width="100%" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-1.5.0-ffc107?style=flat-square&labelColor=1c1c1f" alt="Version 1.5.0" />
  <img src="https://img.shields.io/badge/licence-GPL%20v3-7fd99a?style=flat-square&labelColor=1c1c1f" alt="GPL v3" />
  <img src="https://img.shields.io/badge/image-ghcr.io-5eb6ff?style=flat-square&labelColor=1c1c1f" alt="Image on ghcr.io" />
  <img src="https://img.shields.io/badge/database-none-c2c2cc?style=flat-square&labelColor=1c1c1f" alt="No database" />
</p>

Notespice is a self-hosted notes app with no database. Every note is a
plain markdown file in a folder you choose, so you can read, edit, move
or back up your notes with any other tool, and walk away from this app
whenever you like without leaving anything behind.

It is one small container, a Rust backend, and a frontend with no build
step and nothing loaded from a CDN.

<p align="center">
  <img src="docs/images/editor.png" alt="The Notespice editor with a note open, showing a table, a checklist and a callout" width="100%" />
</p>

## How it works

<p align="center">
  <img src="docs/images/how-it-works.png" alt="Three steps: a folder on your disk, one small container, any browser" width="100%" />
</p>

## Quick start

```yaml
services:
  notespice:
    image: ghcr.io/gh-lm/notespice:latest
    container_name: notespice
    restart: unless-stopped
    volumes:
      - /opt/media/notes:/notes
      - /opt/notespice:/data
    ports:
      - "8080:8080"
```

```bash
sudo mkdir -p /opt/media/notes /opt/notespice
sudo chown -R 1000:1000 /opt/media/notes /opt/notespice
docker compose up -d
```

Open <http://localhost:8080> and finish set-up there. The first page
asks for the set-up code, which the server prints in its log, then a
username, a password of at least 12 characters and a code from an
authenticator app. It then shows ten recovery codes to keep safe.

The container runs as a non-root user (UID and GID 1000), not root, so
the `chown` above matters: without it Notespice cannot write to the
mounted folder and will fail to create or update notes. Run it when you
first create the directories, and again if you are moving an existing
install across.

Notes (`*.md`) and attachments (`files/`) end up under
`/opt/media/notes`, and that is the one directory worth backing up.
`/opt/notespice` holds app-only state, currently just the
recently-viewed and pinned lists. It is safe to lose, and kept separate
on purpose so it never mixes in with your actual notes.

Put this behind a TLS-terminating reverse proxy (nginx, Caddy, Traefik
or Tailscale Serve) for anything beyond local testing. The `Secure`
cookie flag is on by default and needs the browser to have reached the
app over HTTPS, and so does installing it as a PWA.

To update:

```bash
docker compose pull
docker compose down
docker compose up -d
```

`docker compose up -d` on its own will not re-pull a cached `:latest`.

### Without Docker

You need a reasonably current stable Rust toolchain. Install one from
[rustup](https://rustup.rs) if your package manager's version is old.

```bash
git clone https://github.com/gh-lm/notespice.git
cd notespice
cargo build --release
NOTES_DIR=./notes NOTES_DATA_DIR=./appdata NOTES_INSECURE_COOKIES=true ./target/release/notespice
```

Service workers need HTTPS, with `localhost` exempt for testing, so
offline support and "Add to home screen" only work once this is served
over TLS on a real domain.

## Writing in it

The editor shows your note laid out, and one click shows the markdown
underneath it. Both are the same file: nothing is translated into a
private format on the way to disk.

<table>
<tr>
<td width="50%"><img src="docs/images/markdown.png" alt="The same note shown as raw markdown" /></td>
<td width="50%" align="center"><img src="docs/images/phone.png" alt="Notespice on a phone" width="46%" /></td>
</tr>
<tr>
<td align="center"><b>The markdown behind the note</b></td>
<td align="center"><b>The same notes on a phone</b></td>
</tr>
</table>

In the editor, Tab and Shift+Tab indent and outdent a list item and move
between table cells. To leave a list by keyboard, press Escape and then
Tab. To leave a table, press Tab in its last cell or Shift+Tab in its
first. The note list is a column of buttons: Tab reaches it, the up and
down arrows move along it, and Enter opens a note.

The converter is small and hand-written for this app. There is no
third-party editor library and nothing fetched from a CDN, so there is
nothing to version-mismatch or quietly break.

## What it does

- A markdown toolbar covering the parts of GitHub Flavored Markdown
  most people use: headings, bold, italic, strikethrough, inline code,
  bullet, numbered and checkbox lists with indent and outdent,
  blockquotes, fenced code blocks, horizontal rules, tables, links,
  images, attachments, footnotes, and GitHub-style callouts
- No database. Every note is a `.md` file you can open, edit or move
  with any other tool, even while the app is running
- Images, uploads and file attachments, stored beside your notes and
  referenced by ordinary markdown links
- Full-text search as you type, with notes named for the words listed first
- Pinned notes first, then the rest in the order picked: last used,
  last edited, oldest edit first, A to Z, Z to A, longest or shortest
- Undo and redo
- Export one note as markdown or PDF, or everything as one dated zip,
  with a password if wanted, and import that same zip back in without
  ever overwriting
- Installable as a PWA, with the app shell working offline
- Plain light or dark, following the device or fixed to one, with six
  highlight colours to pick from: yellow, blue, green, purple, orange
  and pink
- Login with a passkey, or with a password plus a code from an
  authenticator app, with recovery codes for a lost phone
- Argon2id password hashing, per-IP login rate limiting, and the other
  choices listed under [Security](#security)
- Self-hosted Trindle Sans under the SIL Open Font Licence, so no font
  CDN and no external font request of any kind

## Settings

| Variable | Required | Default | What it does |
|---|---|---|---|
| `NOTES_DIR` | no | `/notes` | Where `.md` files and their `files/` attachments live. This is the vault. |
| `NOTES_DATA_DIR` | no | `/data` | Where app-only state lives. Not notes. |
| `NOTES_PORT` | no | `8080` | Port to listen on |
| `NOTES_INSECURE_COOKIES` | no | `false` | Set to `true` **only** for local testing over plain `http://`. It removes the `Secure` flag from the session cookie, so never set it in production. |

Everything about logging in is set in the app under Settings, then
Login settings: passkeys, the authenticator app, recovery codes, the
password and the site address passkeys belong to.

### Moving from an older version

Older versions read the password from `NOTES_PASSWORD`. After the update
the first page asks for set-up, and the old password works in place of
the set-up code. Once set-up is finished, remove `NOTES_USERNAME` and
`NOTES_PASSWORD` from the Compose file.

### Locked out

Run `docker exec notespice ./notespice reset-login`, then restart the
container and finish set-up again. This removes only the login; notes
are not touched.

## Where your notes live

Every note is `<NOTES_DIR>/<title>.md`, a plain UTF-8 markdown file. The
filename is the note title. Anything you insert into a note, whether an
image, a PDF or any other attachment, is uploaded to
`<NOTES_DIR>/files/<name>` and referenced by a relative link, so the
whole vault stays one bind-mounted directory.

There is no database and no hidden index that matters: the search index
lives in memory and rebuilds from these files every time the app starts.
You can add, edit or delete `.md` files, or drop files straight into
`files/`, while the app is stopped. You can do it while it is running
too, though you will need a restart to pick the change up, because the
index does not watch the filesystem.

`NOTES_DATA_DIR` holds three small JSON files: `.recent.json`, an array
of up to ten titles most-recent-first, `.pinned.json`, an array of
pinned titles, and `account.json`, the login. Delete either of the first
two and you lose nothing but the sidebar ordering or the pins. Delete
`account.json` and the next start asks for set-up again.

Note titles and attachment filenames both go through the same allow-list
sanitiser before touching the disk. Duplicate uploads get a `-2`, `-3`
suffix rather than overwriting. Fetching an attachment needs the same
session cookie as everything else, so nothing is reachable by a
logged-out visitor just because it is rendered as an `<img>` tag.
Uploads are capped at 20MB per file.

## Export and import

The note menu, the three dots at the top right of a note, exports that
note. **Settings**, at the foot of the sidebar, exports everything and
imports.

**Export as Markdown** downloads the open note as its own file, as it
is at that moment, built entirely in the browser. **Export as PDF** goes
through the browser's own print-to-PDF rather than a rendering library.

**Export all notes** downloads every note and attachment as one zip named
`YYYY-MM-DD_notes.zip`: notes at the root as `.md` files, attachments
under `files/`. An export is the same shape as an import, so it is also
a valid import.

**Export with password** asks for a password of at least 12 characters
and downloads `YYYY-MM-DD_notes-locked.zip`. Inside is the ordinary
export, locked with AES-256, so even the note titles stay hidden until
the password is given. It opens with 7-Zip or a similar app, and its
inner zip can then be imported. The password is not kept anywhere, so a
lost one cannot be recovered.

**Import** takes that same zip, or a single loose `.md` file whose
filename becomes the note title. It never overwrites. A title that
already exists gets a `(1)`, `(2)` suffix instead, so re-importing an
export you already have adds a copy rather than silently replacing
anything.

## Security

Found a vulnerability? [SECURITY.md](./SECURITY.md) says how to report
it. What follows is about what is already built in.

- Logging in needs a passkey, or a password plus a code from an
  authenticator app or a one-use recovery code. Passkeys must check a
  fingerprint, face or PIN, and each passkey challenge works once and
  expires after five minutes.
- The login lives in `account.json` in the data folder, readable only
  by the app's user. It holds the Argon2id password hash, the
  authenticator secret, SHA-256 hashes of the recovery codes and the
  passkeys' public keys. Changes to login settings need the password and
  a code from the last ten minutes.
- Sessions are opaque random tokens held server-side. The cookie itself
  carries no information, so nothing meaningful leaks if it is captured
  outside TLS.
- Failed passwords, codes and set-up attempts are rate-limited per
  source address (per /64 for IPv6), eight per fifteen minutes. A
  passkey cannot be guessed, so passkey login stays open even when an
  address is locked out, and each address may hold only five passkey
  challenges at once.
- Every note title passes through an allow-list sanitiser before it
  touches the filesystem, closing off requests that try to climb out of
  the notes folder at the one place all note I/O goes through.
- The container runs as a non-root user and the base image's OS packages
  are patched at every build.
- Request bodies are capped at 25MB, covering the 20MB per-file
  attachment cap plus multipart overhead. Zip imports are additionally
  capped on decompressed size, 20MB per entry and 200MB per archive, so
  a crafted zip bomb cannot exhaust the server.

## Building it yourself

```bash
git clone https://github.com/gh-lm/notespice.git
cd notespice
docker build -t notespice .
```

The published image is built by
the workflow in `.github/workflows/release.yml` when a
version tag is pushed, and lands at `ghcr.io/gh-lm/notespice`.

### What is in the repository

```
notespice/
├── src/                      # Rust backend (axum)
│   ├── main.rs
│   ├── account.rs            # the login file, codes and passkey checks
│   ├── auth.rs               # login steps, sessions, rate limiting
│   ├── handlers.rs           # HTTP route handlers for notes and files
│   ├── signin.rs             # HTTP route handlers for login and set-up
│   ├── store.rs              # note, attachment and recent-view file I/O
│   └── search.rs             # in-memory inverted-index search
├── static/                   # Frontend: plain HTML, CSS and JS, no build step
│   ├── index.html
│   ├── app.js
│   ├── look.js               # light, dark and highlight colour
│   ├── style.css
│   ├── manifest.json         # PWA manifest
│   ├── sw.js                 # service worker, app shell only, no note data
│   ├── icons/
│   └── fonts/                # self-hosted Trindle Sans (variable)
├── site/                     # The notespice.org website
├── tools/
│   ├── build_pages.py        # builds the website pages, demo and source download
│   └── demo.js               # stands in for the server in the website demo
├── tests/
│   ├── converter.test.js     # Markdown converter checks, no browser needed
│   ├── demo.test.js          # the website demo's stand-in server
│   ├── e2e-roundtrip.js      # Writer and Markdown suite in a real browser
│   ├── roundtrip-fuzz.js     # hundreds of made-up notes through Writer and back
│   ├── e2e-login.js          # login, set-up and passkeys in a real browser
│   ├── e2e-export.js         # export with password in a real browser
│   ├── server.js             # starts a throwaway server for the browser suites
│   └── test_build_pages.py   # the website generator's Markdown
├── docs/images/              # The pictures in this README
├── .github/workflows/        # Builds and publishes the image
├── Cargo.toml
├── Dockerfile
├── docker-compose.yml
├── CHANGELOG.md
├── SECURITY.md
└── LICENSE
```

The Writer and Markdown converter is guarded by
`tests/e2e-roundtrip.js`, which covers the supported feature set in both
directions, plus real toolbar and keyboard use, driven against a
throwaway server in a real browser. `tests/e2e-login.js` covers set-up,
codes, passkeys and Login settings the same way, `tests/e2e-export.js`
covers export with password, and
`tests/roundtrip-fuzz.js` sends 300 made-up notes mixing every kind of
block through the Writer and back. All four need
`cargo build --release` first. `tests/converter.test.js` and
`tests/demo.test.js` run under `node --test` with no browser. Anything
touching the editor, the converter or Enter and paste handling must pass
all of these before it ships. `python3 -m unittest tests/test_build_pages.py`
checks the website generator.

This app exists to be small enough to read top to bottom. No frontend
build step, no database, no dependency that is not earning its place.

Comments are stripped from the published code to keep it lean.

## Licence

Copyright (C) 2026 the Notespice authors.

Notespice is free software: you can redistribute it and modify it under
the terms of the GNU General Public License version 3, as published by
the Free Software Foundation.

It is distributed in the hope that it will be useful, but WITHOUT ANY
WARRANTY, without even the implied warranty of MERCHANTABILITY or
FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](./LICENSE) for the full
text, or <https://www.gnu.org/licenses/>.

Releases up to and including 1.8.24 were published under the MIT
Licence. That grant cannot be withdrawn, so those versions stay
available on those terms. Everything from 1.8.25 on is GPL v3.

[CHANGELOG.md](./CHANGELOG.md) has the version history.

## Disclaimer

This software is provided "as is", without warranty of any kind, express
or implied. See the LICENSE file for the exact legal terms. You use it
entirely at your own risk.
