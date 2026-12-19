# Android release build — version and signing

Nothing secret lives in this repository. The release version and the signing
key come from the owner at build time. A release build is refused unless:

1. `BUILDLOG_SERVER_URL` in the page is an `https://` address (existing guard), and
2. a complete release signing key is supplied (below).

## Version

Default is `versionCode 1`, `versionName "1.0"`. For each Play upload, raise the
code (it must always go up) and set the name, either on the command line:

    ./gradlew bundleRelease -Pbuildlog.versionCode=2 -Pbuildlog.versionName=1.1

or in `~/.gradle/gradle.properties` (outside the repository):

    buildlog.versionCode=2
    buildlog.versionName=1.1

## Signing key

Create an upload key once with `keytool` (or Android Studio > Build > Generate
Signed Bundle) and keep it, and a backup, **outside git** (`*.jks` and
`*.keystore` are ignored anyway). Losing it means asking Google to reset the
upload key.

Then either put a properties file at `buildlog-app/android/keystore.properties`
(ignored by git) or anywhere else and point `BUILDLOG_KEYSTORE_PROPERTIES` at it:

    storeFile=/Users/you/keys/buildlogger-upload.jks
    storePassword=…
    keyAlias=upload
    keyPassword=…

A relative `storeFile` is read relative to the properties file. Each value can
instead come from the environment (useful on a build server):
`BUILDLOG_STORE_FILE`, `BUILDLOG_STORE_PASSWORD`, `BUILDLOG_KEY_ALIAS`,
`BUILDLOG_KEY_PASSWORD`. Environment values win over the file.

To build an unsigned release on purpose (for example to inspect it), add
`-Pbuildlog.allowUnsignedRelease=true`. Such a build cannot be uploaded.

## Build

    cd buildlog-server && node tools/sync.js --release
    cd ../buildlog-app && npx cap sync
    cd android && JAVA_HOME=~/.local/jdk-21 ./gradlew bundleRelease

The bundle is `app/build/outputs/bundle/release/app-release.aab`. Check it on a
real phone before uploading; uploading to the Play Console is done by the owner.

## Share memory (RUD-13)

The PhotoShare plugin writes each share to its own folder,
`cache/share/<unix-seconds>-<uuid>/`, decoding one photo at a time, 64K at a
time, straight to disk; a photo never has a second full-size copy in Java memory.
Folders are kept after the sheet closes (the receiving app may still be reading)
and removed once per app start when the name time is more than 7 days old or
more than 7 days ahead. A second share while one is open resolves
`{ shared: 0, busy: true }`.

The remaining memory risk is before the plugin runs: the page sends every photo
as base64 in one bridge message, which the WebView and Capacitor hold as a JS
string, a Java String and a parsed JSONObject at once (iOS measured about
1.06 GiB for 100 × 3 MiB photos). No limit inside the plugin can lower that
peak, so none is set; the earlier draft's 100-file / 32 MiB cap was dropped
because it only turned large shares into downloads. The fix is a bridge change
on both platforms, `begin` → `addFile` (one photo per message) → `present` /
`cancel`, which needs a change in the shared page and is not made here.
Not yet measured on a real Android device.
