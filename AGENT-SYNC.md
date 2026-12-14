# Agent sync log — read this first, update it last

Every Claude session on Build Logger reads this file before starting work and
adds a line to the **Log** when it finishes. This covers:

| Session | Machine | Where its own transcript lives (not in git) |
|---|---|---|
| Claude in Xcode (iOS) | Mac | `~/Library/Developer/Xcode/CodingAssistant/ClaudeAgentConfig/projects/-Users-rudykim-Desktop-BuildLogger-buildlog-app-ios-App/*.jsonl` |
| Claude in Android Studio | Mac | `~/.claude/projects/-Users-rudykim-Desktop-BuildLogger-buildlog-app-android/*.jsonl` |
| Claude desktop / Claude Code | Mac | `~/.claude/projects/-Users-rudykim-Desktop-BuildLogger*/` |
| Any Claude session | PC | `%USERPROFILE%\.claude\projects\...` on the PC |

Transcripts and memories stay on the machine that made them. **This file, in
git, is the only thing every session on every machine shares.** Anything
another session needs to know goes here, and gets committed and pushed.

## Source of truth

- GitHub: `https://github.com/Rudethedude/BuildLogger` branch `main`.
- The Mac checkout at `~/Desktop/BuildLogger/` (worked on by the Xcode session)
  is the latest build of the website, server, iOS app and Android app.
- Old copies in `~/Downloads/buildlog-*` on the Mac are pre-Dec-5 and obsolete.

## Rules for every session

1. **Start:** `git pull` and read this file and `buildlog-app/AGENTS.md`.
2. Change the shared page (`buildlog-server/public/index.html`), not native
   code, then `node tools/sync.js` and `npx cap sync` so the website, iOS and
   Android stay identical. Native changes go to both platforms.
3. After editing the page, `node --check` each inline `<script>` block: one
   duplicate top-level name (e.g. `blobToBase64`, Dec 6) kills the whole app.
4. **Finish:** add a Log line (date, machine/session, what changed, what the
   other platform still needs), commit, push.
5. If the Log shows another session mid-task on the same files, don't edit them.

## Machine notes

- **Mac / Xcode session:** cannot write to the home folder (`~/.gradle`,
  `~/.android`), so Gradle and the emulator hang there. Android builds belong
  to the Android Studio session.
- **Mac / Android Studio session:** can run Gradle and the `BuildLog_Test`
  emulator; its edit tool runs out of memory on `index.html` (~24k lines),
  so page edits there go through an exact-match Node script.
- **PC:** Windows checkouts need `git config core.symlinks true` (and Developer
  Mode on) or the `AGENTS.md` / `CLAUDE.md` links become one-line text files.
  Mac-only paths in `AGENTS.md` (`~/.local/node`, `~/.local/jdk-21`) don't apply.

## Current state (2026-12-13)

- `main` at `c4a62f9` ("Sign-up by an invited team member joins that team"),
  level with GitHub; working tree clean.
- All page copies identical (server `public/`, `www/`, iOS, Android).
- Android debug build rebuilt Dec 12 with that page and checked on
  `BuildLog_Test` (fingerprint sign-in).
- iOS: last build attempt stopped on signing because Xcode's run destination
  was a real iPhone; pick a simulator (or set a development team) and rebuild.
- Open items: launch screens; Render deployment URL for `BUILDLOG_SERVER_URL`.

## Log

Newest last. One line each: `date · machine/session · what changed · follow-up`.

- 2026-12-04/05 · Mac/Xcode · login-first, biometric sign-in, Back button,
  project moved to `~/Desktop/BuildLogger` as one repo, renamed Build Logger,
  BL icons, crew app fixed.
- 2026-12-06/07 · Mac/Xcode · Photos tab: icons, tap-to-preview, long-press
  select, keyboard lift, PhotoShare plugin (iOS + Android), blobToBase64 fix.
- 2026-12-07 · Mac/Android Studio · Photos hint now has a Select button;
  Android verified. iOS needed a rebuild.
- 2026-12-10 · Mac/Xcode · `3c920f9`, `6d4f50b`, `c4a62f9` pushed (phone
  layout, photo selection/sharing, Gradle 9.6, invited sign-up joins team).
- 2026-12-12 · Mac/Android Studio · synced Xcode through 12-12 22:15Z,
  Android rebuilt and checked. Nothing for iOS.
- 2026-12-13 · Mac/Claude desktop · added this file so PC and Mac sessions
  share one log; no code changes.
