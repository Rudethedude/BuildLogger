# Build Logger — instructions for coding agents (Codex and others)

Claude sessions read `CLAUDE.md`; this file is the same instructions for any
agent that reads `AGENTS.md` (OpenAI Codex, Gemini in Android Studio, …).

## Before any work

1. `git pull`.
2. Read **`AGENT-SYNC.md`** (shared log of what every session — Claude in Xcode,
   Claude in Android Studio, Claude on the PC, Codex — has done, and the
   machine notes) and **`buildlog-app/AGENTS.md`** (how the apps are built and
   kept in sync). If the Log shows another session mid-task on the same files,
   don't edit them.

## Review first

Several agents work on this repository. Unless the user asks you to change
something, **report findings without editing files**: list each problem with
the file, line, what goes wrong and how you'd fix it, and let the user decide
who fixes it.

## The rules that matter most

- **One source page.** The owner app's screens and behaviour live in
  `buildlog-server/public/index.html`, which is also the website. The iOS and
  Android apps show a copy of it. Change that file, never the copies:
  `buildlog-app/www/index.html`, `buildlog-app/ios/App/App/public/`,
  `buildlog-app/android/app/src/main/assets/public/` are generated.
- After editing it: `cd buildlog-server && node tools/sync.js`, then
  `cd ../buildlog-app && npx cap sync`, so the website, iOS and Android stay
  identical. The crew app comes from `buildlog-server/public/field.html` the same way.
- **Syntax-check the page after every edit:** extract each inline `<script>`
  block and run `node --check` on it. The main script is one global scope; a
  single duplicate top-level name (e.g. `blobToBase64`, Dec 2026) breaks the
  whole app.
- Every server call in the page uses `API_BASE + '/api/...'`, never a bare `/api/...`.
- Native changes (permissions, plugins, Info.plist, AndroidManifest, Gradle)
  go to **both** iOS and Android with the same intent.
- Keep Capacitor on 8.x (iOS 15 support) and TypeScript on ^5.
- Don't commit secrets: `.env` files, Stripe/R2/SMTP keys, signing keys.

## Where things are

| Folder | What |
|---|---|
| `buildlog-server/` | Node + SQLite server, and the website (`public/`) |
| `buildlog-app/` | Owner app: `ios/` (Xcode), `android/` (Android Studio), `www/` |
| `buildlog-field-app/` | Crew app (iOS + Android) |
| `growth-model/` | Growth model page |

Ignore `node_modules/`, `build/` and `DerivedData` folders.

## When you finish

Add one line to the **Log** in `AGENT-SYNC.md` (date · machine/agent · what
changed · what the other platform still needs), commit, and push.
