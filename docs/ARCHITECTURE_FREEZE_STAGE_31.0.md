# ARCHITECTURE FREEZE: STAGE 31.0

Stage 31.0 is declared frozen.

## What Stage 31 Changes

Ephera can be installed as an app. Nothing about how a file travels, is encrypted or is stored
changes, and nothing is kept on the device: the installed app is the website in a window of
its own.

### What a browser is told

- `client/manifest.webmanifest`, the web app manifest, named in the head of `index.html`. It
  gives the app's name (Ephera), where it opens (`/?dashboard=1`: the dashboard, without the
  intro), that it opens in a window of its own (`standalone`), its colours, its icons, and two
  screenshots for the browser's install dialog. Its `id` is `/`, so where it opens can change
  later without making it another app.
- Icons: `icon-192.png` and `icon-512.png` are the logo as it is, corners see-through, for
  computers. `icon-maskable-512.png` puts the logo on a full square, inside the circle Android
  may cut an app icon to. iPhones keep `apple-touch-icon.png`, and
  `apple-mobile-web-app-title` names the icon "Ephera" there.
- Screenshots: `screenshot-wide.jpg` (1280 × 768) and `screenshot-phone.jpg` (780 × 1688), the
  dashboard's first screen, which Chrome shows in its install dialog.
- The server sends the manifest by its name at the top only, as `application/manifest+json`
  (`APP_FILES` in `server/static.js`). The icons and screenshots are ordinary images.
- `npm run build:app-images` (`scripts/app-images.cjs`) draws the icons from `favicon.svg` and
  takes the screenshots from the running app. Drawn twice, the icons are the same byte for byte.

### No service worker

Chrome stopped requiring a service worker to install a site in version 108 on Android and 112
on computers. Ephera has none, and Chrome's own check (`Page.getInstallabilityErrors`, in an
ordinary profile) finds nothing in the way. So the installed app needs the internet as the
site does, and keeps nothing: no files, rooms, history or stored copy of the page.

### "Install app"

Chrome and Edge offer to install a site once per page load (`beforeinstallprompt`), when they
judge that the visitor uses it; Chrome waits for at least one click and some time on the site.
The offer can come before the buttons are drawn, so `preloader-boot.js` keeps it
(`window.__epheraInstall`). The browser's own prompts are left as they are.

- The dashboard has an "Install app" button in its top bar while the browser offers it and no
  room is open. Not on phones (560 px wide and narrower): the bar has no room for it there, and
  the browser's own prompt and menu are the way.
- The landing page has one in its top bar, drawn only once there is an offer, so the HTML never
  holds it. It shows from 640 to 767 px and from 1024 px. Between 768 and 1023 px the bar also
  holds How it works and Privacy, and a fourth button would break it onto two rows.
- Pressing either opens the browser's dialog once. The offer is then used up, and the button
  goes. After an install (`appinstalled`) neither shows.
- Other browsers (Safari, Firefox) install from their own menus, or not at all. The guide has a
  ninth chapter, "Install Ephera as an app", which says how on each kind of device, and one
  card now reads "No account, no install needed".
- On wide screens the guide's chapters stand two to a row; an odd last chapter spans the row.

## Canonical Components

- `client/manifest.webmanifest`; `client/icon-192.png`, `client/icon-512.png`,
  `client/icon-maskable-512.png`, `client/screenshot-wide.jpg`, `client/screenshot-phone.jpg`;
  `scripts/app-images.cjs` (`npm run build:app-images`)
- `server/static.js` (`APP_FILES`); `server/test/static.test.js`
  (`testServesTheAppManifestByNameOnly`)
- `client/index.html`: the manifest link, `apple-mobile-web-app-title`, `#install-app`
- `client/preloader-boot.js`: the install offer, `window.__epheraInstall`
- `client/app.js` (`renderInstallOffer`); `client/app.css` (where `#install-app` is not shown)
- `client/premium-dashboard/src/installOffer.js` (`useInstallOffer`, `installApp`);
  `LandingNav.jsx` (`#landing-install-app`); `HowToUseSection.jsx` (chapter 09);
  `src/index.css` (an odd last chapter spans the row)
- `e2e/mobile-layout.e2e.cjs`: `runInstallableApp`; the manifest in `runPageHead`

## Compatibility

Nothing between two devices changes. The Content Security Policy is unchanged: its
`default-src 'self'` already covers a manifest from the site itself. Browsers that do not
install sites ignore the manifest.

## Stage 31 Invariants (Non-Negotiable)

- Ephera is installable without a service worker; nothing is kept on the device to make it so.
- The manifest is served only by its name at the top, as `application/manifest+json`.
- Every icon and screenshot it names exists at the size it names.
- The installed app opens on the dashboard and is otherwise the website.
- "Install app" shows only while the browser offers it, never in the HTML, never while a room
  is open, and only where its bar keeps to one row.
- Pressing it opens the browser's own dialog; Ephera neither imitates nor suppresses it.

## Known Limits Left Open

- Installing was checked by Chrome's own verdict on this machine, and the buttons with a
  stand-in for the browser's offer. Nobody has yet installed it on a real Windows computer or
  Android phone.
- On iPhone and iPad it is added by hand from Safari's Share menu; the page cannot offer it.
- Phones get no "Install app" button from the page, and neither do screens from 768 to 1023 px
  wide on the landing page.
- The installed app belongs to the address `ephera.onrender.com`: moving the site to another
  address would mean installing it again.
- It sleeps when the site does, outside the keep-awake hours, and opening it then waits for
  the site to wake.
- The screenshots show the dashboard's first screen. When that screen changes, they are taken
  again with `npm run build:app-images`.

## Change Gate

Any change touching Stage 31 behavior must:

- Pass `npm run scan`
- Pass `npm test`
- Pass `npm run e2e:mobile` and `npm run e2e:cross-browser`
- Run `npm run build:app-images` when the logo or the dashboard's first screen changes, and
  commit the images with the change
