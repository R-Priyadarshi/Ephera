# ARCHITECTURE FREEZE: STAGE 47.0

Stage 47.0 is declared frozen.

## What Stage 47 Changes

Talk live and Show my screen move from the end of Send's buttons, which are for files, into a
card of their own, Live. Nothing that passes between devices or servers changes, and nothing
new is stored anywhere.

### The Live card (`client/index.html`, `client/app.css`, `client/app.js`)

- **What it holds.** `#live-card`: Talk live (`#talk-live`) and Show my screen
  (`#show-screen`), the same buttons with the same rules as in Stage 46, under "Straight
  between your devices. Nothing is recorded or kept."
- **When it shows.** While either button does (`renderLiveCard`, run at the end of
  `renderTalkButton` and `renderScreenButton`): once a device is connected, and never where
  neither can work, as in Tor Browser or any browser without WebRTC. A phone's browser cannot
  show its screen, so there the card holds Talk live alone.
- **Where.** On a computer, under Receive and beside Send: Send spans both rows of
  `.transfer-grid`, and the second row (`1fr`) takes what Send needs beyond Receive, so Live
  sits one gap (20px) under Receive. Up to 860px, one column: Receive, Send, Live.
- **Why a button is off.** `#live-why` shows the title of the first of the two buttons that is
  greyed out, which a phone never shows as a tooltip. While the browser asks for the
  microphone Talk live is off, and nothing is said.

### The guide (`client/premium-dashboard/src/components/HowToUseSection.jsx`)

- Show my screen and Talk live are found Under Live, in English and Hindi. The landing page and
  its prerendered HTML are rebuilt from it.

## Tests

- `e2e/webrtc-app.e2e.cjs`: in the call scenario, at 1280px, the card holds both buttons, sits
  under Receive (the same left edge, 20px under it) and beside Send, and says nothing while
  both can be pressed. Through Ephera's relay it says why both are off; without WebRTC it is
  hidden.
- `e2e/cross-browser.e2e.cjs`: on every pairing through Ephera's relay, the card says why both
  buttons are off; where a browser has no WebRTC, as in the Firefox set up like Tor Browser, it
  is hidden.
- `e2e/mobile-layout.e2e.cjs`: from 320 to 768px the card holds both buttons and comes 20px
  after Send, and it is checked for clipping with the other cards.
