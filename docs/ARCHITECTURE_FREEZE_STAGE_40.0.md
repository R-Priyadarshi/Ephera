# ARCHITECTURE FREEZE: STAGE 40.0

Stage 40.0 is declared frozen.

## What Stage 40 Changes

Six things on the sending device and one in how the app looks. No message between devices
changes, nothing new is stored anywhere, and a device from an earlier stage receives
everything Stage 40 sends as ordinary files.

### Camera or voice (`client/capture.js`)

A window opened from Camera or voice under the send buttons, shown only where the browser
can reach a camera or a microphone (`navigator.mediaDevices.getUserMedia`).

- **Photo, Video, Voice.** Each mode asks only for what it needs: a photo the camera alone,
  a voice note the microphone alone, a video both. Changing mode stops the old stream before
  the new one is asked for. Switch camera appears when the device has more than one. The
  shutter is ready as soon as the camera is granted, without waiting for its first picture,
  so a camera that never sends one cannot hold it; pressed too soon, it says so.
- **A photo** is the camera's current frame drawn on a canvas and written as JPEG at 0.92:
  no location, no device details, nothing but the picture. A camera that faces the user is
  shown mirrored and saved as the camera sees it.
- **A recording** is what `MediaRecorder` writes: MP4 where the browser writes it, as every
  phone plays it, then WebM, then Ogg for a voice note. It is played back from the page's
  memory before it is added, which needs `media-src 'self' blob:` in the security policy;
  nothing else in the policy changes.
- **Names** are photo-1.jpg, video-1.mp4 or .webm, and voice-1.m4a, .webm or .ogg, counted in the tab.
- **Use it** adds the file to what is already chosen, as a pasted file is added; with a folder
  chosen it starts a new list, as a folder goes as a folder. **Again** throws it away.
- **Closing** (Close or Esc) stops any recording without keeping it, stops every track, and
  releases the blob URL. An Esc that closes the window is marked as handled, so it is not
  counted towards a quick exit. A track the system ends (another app took the camera, the
  phone locked) stops the recording and keeps what was made.

### Black out or crop (`client/photo-edit.js`)

Shown when the chosen files include a photo (JPEG, PNG, WebP, AVIF, HEIC or HEIF by type).

- The photos open one at a time, upright as they are seen (`imageOrientation: 'from-image'`),
  with Previous and Next. Black out and Crop are drawn by dragging, with a pointer, a finger
  or a pen; Undo, or Ctrl+Z, takes back the last one. The last crop counts; every box stays.
- Rectangles are kept in the photo's own pixels, so the picture on screen (at most 1,600
  pixels on its longer side) is only a view of them.
- **Done** draws each changed photo afresh on a canvas: the crop, then each box in solid black,
  rounded outwards to whole pixels, then written out (PNG stays PNG, everything else is JPEG
  at 0.9), named as before with its new ending. Nothing under a box survives, as it would
  under a blur, and none of the original's hidden details are copied. **Send smaller copies**
  scales every photo in the window to at most 2,048 pixels on its longer side, edited or not.
- The edited files take their originals' places in the list, and the hidden-details check
  runs on them as on any file. A photo the browser cannot open is said to be sent as it is.
  Cancel, or Esc, changes nothing.

### Quick exit (`client/app.js`)

A button in the top bar, and Esc pressed twice within 700 ms, not held and not composing
text. It hides the page at once (`body.hidden`), says goodbye to the room as Leave room does
(waiting at most 0.4 s for it to leave without a server), ends the session, and calls
`location.replace('about:blank')`, which puts the blank page in this one's place in the tab's
history. The question before closing mid-transfer is skipped. What the browser keeps in its own
list of sites visited is outside the page's reach, and the guide says so. Below 430 px, with
two buttons in the top bar (About Ephera or Leave room, and Quick exit), the mark stands for
the name, About Ephera reads About (screen readers still hear the whole name) and the
buttons are a little narrower, so the bar keeps its two rows at every width, even in the wide
DejaVu Sans of a bare Linux machine.

### The security code as four words (`client/spoken-code.js`)

The eight characters of the security code are 40 bits (32 symbols each). Read as a number in
base 1,296 they are four words from the EFF's short word list 1 (1,296^4 is about 2^41.4, so
every code has its own four words and the words carry exactly what the characters do). The
list's words are three to five letters long and chosen not to sound alike; "yo-yo", which
sounds like "yoyo", is "yacht" here. The words are shown under the code on a call's terms:
they are not a secret, and a passphrase is never to be read out. Words: the EFF's short word
list 1, by the Electronic Frontier Foundation, under the Creative Commons Attribution 3.0 US
licence (https://www.eff.org/dice), with that one change.

### Hide file names (`client/app.js`, `withPlainNames`)

A tick box under the hidden-details boxes, off at first. When ticked, the files about to be
sent are wrapped (no bytes are copied) under names made from their type: photo, video, audio
or file, a count, and the original ending, lowercased, when it is one to eight letters and
digits. The wrapped file is the one the offer lists and the transfer names, so both devices
show the same plain name. Not shown for a folder.

### Check a file's fingerprint (`client/app.js`)

The first panel under Advanced. A chosen file is read by the same worker that takes every
transfer's fingerprint and shown in the same form, with Copy. Compare with takes 64 hex
characters, or the first 16, with spaces, colons and dashes ignored and in either case, and
says the same, not the same, or that what was typed is not a fingerprint. Nothing is sent and
no room is needed.

### Light, and more contrast (`client/app.css`)

The app's fixed colours are written from the colour names they already matched, with
`color-mix()`, so the dark look is the same to the pixel. Under `prefers-color-scheme: light`
the colour names take a light set, each text colour at least 4.5:1 on every surface, and the
body takes its colour and background back from `landing-react.css`, which comes later in the
page and sets them for the landing page. `prefers-contrast: more` strengthens lines and the
quieter text in both. The landing page and the intro keep their own colours.

### The landing page

A promise in each of the three groups (Four words for a call, Quick exit, Black out before
sending) and the new parts in the guide: Quick exit under rooms; Camera or voice, Black out or
crop and Hide file names under sending; Check a file's fingerprint under Advanced; and the
four words in the security code's entry.

## What Stays

The wire protocol, the encryption, the offers, resuming, the hidden-details cleaners and every
element id the app and its tests use. Nothing is written to the device: captures, edits and
fingerprints live in the tab's memory and go with it.

## Tests

- `client/test/spoken-code.test.js`: the list's size, uniqueness, word lengths and the one
  change; that four words always fit; a round trip over thousands of codes and the edge ones;
  fixed examples; and anything but the screen's own form refused.
- WebRTC `capture-and-tools`: the same four words on both devices; a photo and a voice note
  made from a stand-in camera and microphone, sent, a JPEG with no EXIF and a real recording,
  every track stopped once the window closes, and the two Esc presses that closed it not
  taken as a quick exit; a photo blacked out and cropped and another made smaller, checked
  pixel by pixel on arrival; plain names on arrival; a fingerprint checked with no transfer,
  in short and full form, changed and mistyped; and Esc once, then twice slowly, then twice
  quickly, which leaves for a blank page without adding to the tab's history while the other
  device is told.
- The layout gate: the camera window, the black-out window and the fingerprint panel at every
  width, three promises more, and the start screen's height at 320 px, which the top bar's
  third row had pushed over its limit in DejaVu Sans before the narrower top bar.
