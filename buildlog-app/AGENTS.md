# BuildLogger — notes for AI assistants (Android Studio Gemini, Claude in Xcode)

One product — the website, the iOS app and the Android app — from ONE source page. Keep them identical.
The office and the field crew use this same app. The old separate crew app (`buildlog-field-app/`, `public/field.html`, crew-code sign-in) was retired in Dec 2026.

**Before any work, `git pull` and read `AGENT-SYNC.md` at the repo root** (shared
log for the Xcode, Android Studio and PC sessions). Add a line to it when you finish.

| Where | What |
|---|---|
| `../buildlog-server/public/index.html` | **The source** of the owner app. Also the website. |
| `www/index.html` (this repo) | Copy of the source for the native apps |
| `ios/` | iOS app (Xcode project `ios/App/Buildlogger App.xcodeproj`) |
| `android/` | Android app (open this folder in Android Studio) |
| `../buildlog-server/` | Backend (Node + SQLite), deployed on **Render**, photos in **Cloudflare R2**, billing via **Stripe** |

The server and the app live in one git repository: `~/Desktop/BuildLogger/` (branch `main`).
The owner app's display name is **Build Logger**; its icon is "BL" (white B,
orange `#e8500a` L, on `#1a1f2e`) set in Outfit Bold, on both platforms.

## Rule: every change goes to iOS AND Android AND the website

App screens and behaviour live in the shared page, never in native code.
1. Edit `buildlog-server/public/index.html` (or `www/index.html`, then copy it
   back over the server's file).
2. `cd ../buildlog-server && node tools/sync.js` (copies the page into `www/`;
   `--check` reports drift).
3. `cd ../buildlog-app && npx cap sync` (copies `www/` into iOS and Android).
4. Rebuild both apps. Native-only changes (permissions, manifest, Info.plist)
   must be made on BOTH platforms with the same intent.

## Tooling on this Mac (not on PATH by default)
- Node: `~/.local/node/bin` · Java 21: `~/.local/jdk-21` · Android SDK: `~/Library/Android/sdk`
- Android build: `cd android && JAVA_HOME=~/.local/jdk-21 ./gradlew assembleDebug`
- Emulator `BuildLog_Test` (PIN 1234, fingerprint #1 enrolled). Unlock with the PIN
  after each emulator restart or apps will not launch.
- `ios/App/App.xcodeproj` is a symlink to `Buildlogger App.xcodeproj` — Capacitor 8's
  CLI only looks for that name. Do not delete it.
- TypeScript is pinned to ^5 (TS 7 breaks Capacitor 8's config loader).
- Capacitor stays on 8.x (all packages 8.6.3) to keep iOS 15 support; 9.x needs iOS 16.

## Server connection
- `BUILDLOG_SERVER_URL` in the page = the deployed server URL (empty = apps run
  local-only). The website ignores it. `localStorage.buildlog_api` overrides it
  on one device for testing.
- Every server call must use `API_BASE + '/api/...'` (never a bare `/api/...`):
  in the apps a relative address points inside the app, not at the server.
- The server allows the apps' origins via CORS (`capacitor://localhost`,
  `https://localhost`); `Vary: Origin` is always sent so cached photos still
  load for canvas stamping.
- Sync: saves carry `__base` (last seen server version). Current → applied
  exactly (deletes propagate); stale → union-merged and returned. Devices pull
  every 30 s while visible and on resume; uploads only when data changed.
- Sign-in waits for `serverDetected()` so biometric/typed sign-ins never run
  against the demo accounts by mistake.
- Local testing: run the server on :3000; Android debug builds may use
  `http://localhost` (with `adb reverse tcp:3000 tcp:3000`) or `http://10.0.2.2`
  (debug-only network config in `android/app/src/debug/`).

## Native features already in place (keep both platforms matching)
- Opens straight on the login page in the apps (landing page is website-only).
- Biometric sign-in: Face ID/Touch ID (iOS Keychain, biometric-locked) and
  fingerprint/face unlock (Android, verified then Keystore-encrypted, 3 tries).
  Credentials never leave the device (Android backup rules exclude them).
- Android Back button: closes the top window → viewer/menu → selection → page
  → home → backgrounds the app (`@capacitor/app`).
- Status bar follows Light/Dark Mode via Capacitor SystemBars.
- Camera: iOS has camera + microphone usage strings; Android declares the
  camera intents in `<queries>`; Android "Take Photo" asks for photos only.
- iOS uses the UIScene life cycle (`SceneDelegate.swift` + Info.plist manifest).
- Photo sharing: a local `PhotoShare` plugin on both platforms (`PhotoSharePlugin.java`
  registered in `MainActivity.java`; `PhotoSharePlugin.swift` registered in
  `MainViewController.swift`, which Main.storyboard uses). The page sends base64
  files and the native share sheet opens; Android's WebView cannot share files itself.
- Keyboard: Capacitor 8 pads the Android app for the keyboard; on phones the page
  also lifts pop-ups above it while typing (`body.kb-typing`).
