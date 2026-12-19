# RUD-12 — iOS share lifecycle fix and memory assessment

Branch `fix/rud9-ios` from `6e34468`. iOS native only; the shared page (`buildlog-server/public/index.html`,
`www/`) and Android are untouched. Mac, Xcode 27.2 (27B52), iPhoneSimulator 27.2 SDK, Capacitor 8.6.3, iOS 15 target.

## What changed (`buildlog-app/ios/App/App/PhotoSharePlugin.swift`)

| Finding | Before | Now |
|---|---|---|
| Shared temp dir deleted on every share | `tmp/share/` removed at the start of each share, so a slow receiver (AirDrop, Files, Mail extension) of the previous share could lose its files | Each share writes to its own `tmp/share/<unix-seconds>-<UUID>/`; nothing is deleted when the sheet closes (complete, cancel or error) or by later shares |
| No cleanup policy | Copies piled up between shares only until the next share wiped them | Once per app launch (plugin `load()`, background utility queue) share folders older than 7 days, or dated > 7 days in the future (clock change), are removed. Age is read from the folder *name*, so no file-timestamp API is used. Unrelated entries (e.g. loose files left by the old version) are left for iOS's own tmp purge |
| Overlapping shares | A second call while a sheet was being prepared/shown deleted the first share's files and attempted a second presentation | One share at a time (`PhotoShareGate`, lock-protected). An overlapping call is **resolved** `{ shared: 0, busy: true }`; it is not rejected, because a rejection makes the page fall through to `navigator.share` and try to open a second sheet. The gate is released on sheet completion (any outcome), on failure to prepare, or if UIKit never shows the sheet (10 s watchdog; only fires if the present completion never ran and the sheet has no window) |
| Failed shares left files | — | A folder is removed immediately only when nothing in it was handed out (all data unreadable, write failure, or the sheet could not be shown) |
| Presenter | `bridge.viewController` (presentation fails silently if something is already presented and the promise never settles) | Topmost presented, not-dismissing controller |
| Memory | All files decoded in one loop; the call (with its full base64 payload) kept alive until the sheet closed | One file decoded/written/released at a time inside `autoreleasepool`; `call.options` cleared after writing so the payload is not retained by the plugin while the sheet is open |
| Names | `.`/`..` were accepted as names | Dot-only names fall back to `photo-N.jpg`; duplicate/unsafe-name handling kept; writes use `.withoutOverwriting` |

Error messages and the `{ shared: n }` result are unchanged for the page.

## Checks run (all on this Mac)

1. `buildlog-app/ios/tests/photosharecheck.sh`: extracts the Foundation-only `PhotoShareGate` + `PhotoShareStore` region
   from the plugin source, compiles it with `photosharecheck.swift` and runs it. **24 passed, 0 failed**. Covers duplicate
   and case-only-duplicate names, traversal/dot names, a subsequent share not touching the first share's files, distinct
   folders for shares in the same second, unreadable/partial/empty batches, discarding only the folder it owns, aged cleanup
   (8-day folder removed, 6.9-day / fresh / legacy / non-UUID entries kept, far-future removed, missing root tolerated),
   and the gate (overlap refused, re-entry after end, 64 concurrent requests → exactly 1 enters).
2. `xcrun --sdk iphonesimulator swiftc -typecheck -warnings-as-errors -swift-version 5 -target arm64-apple-ios15.0-simulator`
   of `PhotoSharePlugin.swift` + `MainViewController.swift` against Capacitor/Cordova 8.6.3 xcframeworks: **pass, no warnings**
   (negative control: injecting a type error into a copy is reported).
3. `xcodebuild -project "Buildlogger App.xcodeproj" -scheme "Buildlogger App" -configuration Debug -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`
   after `npm ci` and `npx cap copy ios` (generated, gitignored assets): **BUILD SUCCEEDED**.
4. Simulator runtime (iPhone 18 Pro, iOS 27.2), using a **temporary, uncommitted** `MainViewController` hook that calls the real
   plugin through the Capacitor bridge with `callAsyncJavaScript`:
   - `tmp/share` seeded with an 8-day-old share folder, a 1-day-old one and a loose `legacy.jpg` → on launch the 8-day folder was
     removed; the other two were kept.
   - Call A (two files both named `site.jpg`) → share sheet shown ("2 Images"); files `site.jpg` and `site (2).jpg` in a new
     `<seconds>-<UUID>` folder; A still pending (sheet open) after 14 s, so the watchdog does not misfire.
   - Calls B and C issued while A's sheet was up → both resolved `{"busy":true,"shared":0}`.
   - A first version of the presentation check (synchronous `presentingViewController == nil`) rejected a valid share in this
     run; it was replaced by the present-completion + watchdog logic above before commit, and the run repeated.

Not exercised: the user tapping Close/an activity (no tap automation available here, so the cancel/complete handler path is covered
only by the gate logic tests and code review), a real slow receiver (AirDrop/Files), iPad popover, iOS 15 runtime (only iOS 27.2
simulator installed), physical devices, Release/archive builds, Instruments profiling.

## Memory assessment (base64 batch)

The page (`sharePhotoFiles`) builds base64 for **every** selected photo and sends them in **one** bridge message. Before any native
code runs, the WebContent process holds the blobs, the base64 strings and the JSON message, and the app process receives and parses
the whole message into an `NSDictionary`. A macOS model of the app-process side (random data, `JSONSerialization` → `NSDictionary`,
then the plugin's per-file decode loop; `phys_footprint`) measured:

| Batch | JSON message | Parsed payload | Extra while decoding |
|---|---|---|---|
| 10 × 3 MiB | 85 MiB | 125 MiB | ~0 MiB |
| 40 × 3 MiB | 328 MiB | 489 MiB | ~0 MiB |
| 100 × 3 MiB | 665 MiB | 1 062 MiB | ~0 MiB |

So the per-file decode is not the risk; the risk is the batch size of one bridge message, roughly 3.5× the raw photo bytes in the
app process alone, plus the WebContent copies. The "held while sheet open" figure could not be measured reliably on macOS: the
allocator keeps freed pages, so footprint does not drop after `options = nil`. Treat the `call.options` clearing as a retention fix,
not as a measured reduction. These numbers are a model, not a device profile. No device jetsam limit was measured and no OOM was
reproduced. A native byte/file cap was **not** added, because the message is already in memory when the plugin is called, so a
cap would not lower the peak. It would only turn large shares into a page fallback (`navigator.share`, which needs fresh user
activation and may silently do nothing).

**Proposed bridge change (needs a shared-page change, so out of scope here; same intent on Android):**
`PhotoShare.begin({ title }) → { id }`, then `PhotoShare.addFile({ id, name, type, data })` once per photo (awaited in sequence,
each base64 string released by the page after its call), then `PhotoShare.present({ id })` → `{ shared, busy? }`, and
`PhotoShare.cancel({ id })` on page-side failure. Peak memory becomes about one photo, and the native side keeps the same folder,
gate and cleanup rules. The page should also treat `busy: true` as "already sharing" rather than as a failure.

## Privacy manifest assessment (no compliance claim)

- The app has no `PrivacyInfo.xcprivacy` of its own. The Capacitor 8.6.3 and Cordova xcframework manifests declare no
  accessed-API types, collected data or tracking.
- The app's Swift sources (`AppDelegate`, `SceneDelegate`, `MainViewController`, `PhotoSharePlugin`) and the iOS sources of
  `@capacitor/app` and `@capgo/capacitor-native-biometric` contain no `UserDefaults`, `systemUptime`, file creation/modification
  date or disk-space API calls (grep). The new cleanup deliberately reads age from folder names, so it adds no
  `NSPrivacyAccessedAPICategoryFileTimestamp` use.
- `@capgo/capacitor-native-biometric` ships no privacy manifest in `node_modules`.
- The final requirement can only be confirmed from an archive's privacy report (Xcode Organizer → Generate Privacy Report) and App
  Store Connect processing. Neither is available here: no signing team is configured (none invented) and no archive or upload was
  made.

## Release inputs still open (not product fixes)

Real HTTPS server URL (the Release run-script guard is unchanged and still refuses builds without it), Apple signing team, approved
privacy/terms details, an archive privacy report, and device QA (share to AirDrop/Files/Mail with a slow receiver, cancel, iPad
popover, iOS 15 device, large-batch memory under Instruments).
