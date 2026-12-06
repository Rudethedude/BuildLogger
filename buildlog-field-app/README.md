# BuildLogger Field — the crew app (iOS & Android)

The phone app for people on site. A crew member can see the company's jobs,
their addresses and phases, and send photos straight into the right phase.
That is the whole app, on purpose.

They cannot see money, documents, client details, or anything else in
BuildLogger. That isn't a UI choice — a field session is a different kind of
session on the server, and every office endpoint refuses it.

## How a crew member gets in

No account, no invite, no password to forget:

1. In the office app, open the account menu → **Field Crew App**.
2. Read them the six-character access code.
3. They enter the company email, that code, and their own name.

The name is what credits their photos in your projects, so you can see who shot
what. If a phone is lost, change the code in that same panel — every crew phone
signs out at once, and photos already sent stay where they are.

## What it does on site

- **Jobs** — current work first, with the address right on the row. Tapping the
  address opens it in the phone's maps app.
- **Phases** — the same phases the office set up, with photo counts.
- **Photos** — camera or gallery. Each one is scaled to 1600px and stamped
  along the bottom with the date, time, job, phase and the phone's location.
- **No signal** — photos are written to the phone before anything is sent, and
  go up on their own when coverage returns. A crew can shoot all day in a
  basement and lose nothing.

A photo sent from the field lands in the office app on its own, within about
twenty seconds, in the phase the crew picked.

## Build

1. **Set your server URL** at the top of `www/index.html`:
   ```js
   window.BUILDLOG_API = 'https://app.yourcompany.com';
   ```
2. `npm install && npx cap sync`
3. Android: `npx cap open android` → Run
4. iOS (Mac): `npx cap open ios` → set your Team → Run

### Permissions to expect

The app asks for the camera and, once, for location. Location is only used for
the stamp: if a crew member declines, or the phone can't get a fix, the photo
still sends — just without coordinates.

## The web version

The same app is served at `/field` by your BuildLogger server. Crews can open
that on a phone and add it to the home screen instead of installing anything.
It behaves identically, offline queue included.

Note the phone camera needs a secure context, so the web version wants HTTPS.
On a plain-HTTP LAN install the gallery picker still works; the packaged app
above has no such restriction.

## Keeping it in step with the server

`www/index.html` is generated from `buildlog-server/public/field.html` plus the
`BUILDLOG_API` line at the top. When that file changes, copy it across and
re-add those few lines, then `npx cap sync`.
