import Icon from './Icon';

const quickSteps = [
  {
    title: 'Open Ephera on both devices',
    short: 'One device creates the room. The other one joins it.',
    details: [
      'Open ephera.pages.dev on both devices and press Start a transfer. Any current browser works, on a computer or a phone.',
      'Keep both tabs open, and both devices awake and online, until the transfer has finished.',
      'The four numbered steps at the top of the screen (Room, Connect, Verify, Transfer) show where you are. The heading under them always says what to do next.'
    ]
  },
  {
    title: 'Device A creates the room',
    short: 'A temporary, private meeting place for two browsers.',
    details: [
      'On Device A, press Create a room. Ephera generates a room ID, a join key and an encryption passphrase in that tab\'s memory.',
      'Creating a room sends no file. It only tells the server that two browsers want to meet.',
      'The screen now shows a join code, the invite and the passphrase, and waits for Device B.'
    ]
  },
  {
    title: 'Send the invite',
    short: 'Give Device B what it needs to get in.',
    details: [
      'Read the join code out to the other person, or send it in a message. It works once, and once Device B has typed it, the passphrase comes across by itself.',
      'Or press Copy link and send it, or press Show QR code and let them scan it.',
      'The link does not contain the passphrase unless you tick the box under it. Without that box, send the passphrase separately (Copy, in the Passphrase card), ideally through a different app.',
      'Every link also carries a secret of its own, after the #, which never reaches the server. The device that opens it uses it to check that nobody is in between.',
      'Copy link and passphrase together puts everything into one message. It is the quickest option; use it when you trust the channel you send it through.'
    ]
  },
  {
    title: 'Device B joins',
    short: 'Type the code, open the link, paste the invite, or scan the QR code.',
    details: [
      'Type the join code under Join a room and press Join, or open the invite link, which joins straight away. Otherwise paste the invite into Join a room and press Join, or press Scan QR code.',
      'A digit typed wrong is caught at once. The two devices then check the code between them; the server only ever sees its first three digits. If it is not the code shown, both screens say so and nothing is sent.',
      'The two browsers now look for a direct route to each other. This normally takes a few seconds.',
      'A join code brings the passphrase along. If a link did not include it, Device B is asked for it. Type or paste it into the Passphrase box; the Verify step turns green on both devices as soon as the two match.'
    ]
  },
  {
    title: 'Device B chooses how to receive',
    short: 'The receiver, not the sender, decides where the bytes go.',
    details: [
      'Save to a folder writes each file straight to disk as it arrives. It is the best choice for large files and is offered in Chrome and Edge on a computer.',
      'Download when finished works in every browser, phones included. The file is held in the tab\'s memory until it is complete and is then handed to the browser as a normal download. The size limit is shown on the button.',
      'Test only receives and checks the files and keeps nothing. Files sent before Device B has picked one wait for it to choose.'
    ]
  },
  {
    title: 'Device A chooses files and sends',
    short: 'Files move only once everything above is in place.',
    details: [
      'Drop files anywhere on the page, or press Choose files or Choose a folder.',
      'If Send is still grey, the line directly under it says exactly what is missing.',
      'Press Send. Device B sees the names, sizes and pictures first, and presses Accept or Decline. A line at the top of the page then shows how far everything has got, and each file has its own row under Transfers, with progress, speed and a Cancel button.'
    ]
  },
  {
    title: 'Finish cleanly',
    short: 'End the session when both people are done.',
    details: [
      'Wait until every row on Device A says Delivered. Sent means the bytes left; Delivered means Device B confirmed it has the whole file.',
      'Press Leave room when you are done. The other device is told that the session ended.',
      'Ephera keeps no copy and no history. If the connection drops, keep both tabs open: the two devices reconnect and the file continues from where it stopped. Once a tab is closed, an unfinished file has to be sent again.',
      'A page nobody uses for ten minutes warns you, then leaves the room and clears itself. It never does so while a file is on its way.'
    ]
  }
];

const threeSteps = [
  ['Create a room', 'On the first device, press Start a transfer, then Create a room. Nothing is sent yet.'],
  ['Bring in the other device', 'Type the join code it shows, open the invite link or scan its QR code. On the same Wi-Fi, tap it under Nearby devices; without internet, the two swap QR codes.'],
  ['Choose files and press Send', 'The other device sees what is coming and accepts it first. At the end, both screens show the same fingerprint for each file.']
];

const goodToKnow = [
  ['tabs', 'Keep both tabs open', 'A transfer lives in the two open pages. Leave them open until every file says Delivered.'],
  ['reconnect', 'A dropped connection is not the end', 'The two devices reconnect and the file continues from where it stopped.'],
  ['devices', 'Any device to any device', 'Phone to computer, computer to phone, phone to phone, tablet to either: any current browser on Android, iPhone, iPad, Windows, Mac or Linux. Chrome and Edge on a computer can also save very large files straight to a folder.'],
  ['noaccount', 'Nothing to sign up for', 'No account and nothing to install. An unused page clears itself after ten minutes, and you can install Ephera as an app if you use it often.']
];

const manualChapters = [
  {
    number: '01',
    eyebrow: 'Invitations',
    title: 'Every way to bring in the second device',
    intro: 'An invite is a temporary ticket. It names the room and proves that the joining device was invited.',
    items: [
      ['Join code', 'A short row of digits at the top of the invite, such as 427 913 802, to read out or send. Type it under Join a room on the other device. Only the first three digits reach the server; the two devices check the rest between them, so a wrong code shows on both screens and nothing is sent. A code works once, and only while its room waits. New code replaces it.'],
      ['Invite link', 'Copy link copies it, and Share opens the device share sheet where the browser has one. Opening the link joins immediately. The secret parts sit after the # in the address, which browsers never send to a server, and Ephera removes them from the address bar as soon as it has read them. One of them is the link\'s own secret: the device that opens the link checks the connection with it, so a server that tried to get in between is caught on both screens.'],
      ['Passphrase in the link', 'Off by default. Tick the box under the link to include it, so that opening the link is all the other device has to do. Anyone who gets that link can then join and decrypt, so only do this over a channel you trust.'],
      ['Copy link and passphrase together', 'One block of text holding the room ID, the join key, the link and the passphrase. Paste it into Join a room on the other device.'],
      ['Show QR code', 'Draws the invite on this screen only; Hide QR code removes it again. The code includes the passphrase, so show it only to the person you are sending to.'],
      ['Join a room', 'Accepts a join code, a pasted invite, a pasted link, or Ephera\'s JSON invite format. Paste reads the clipboard when the browser allows it. A wrong or out-of-date invite is refused with an explanation, and you can simply try again.'],
      ['Scan QR code', 'Uses the camera to read the code on the other screen and joins as soon as it is recognised. Stop camera switches the camera off. QR from a picture reads a screenshot or a photo instead.'],
      ['Nearby devices', 'On the same network, devices with Ephera\'s first screen open see each other, under names made up for this visit. Tap one to ask it to connect; nothing happens until it accepts. Untick Visible to stay out of sight. Nearby devices connect without a passphrase, so check that the security code is the same on both screens.'],
      ['Connect without internet', 'On the first screen. On the same Wi-Fi, or with one device on the other\'s hotspot, one device shows a QR code and the other scans it, then the other way round, and the two connect directly with no server at all. Open Ephera on both while there is still internet, and keep the tabs open.'],
      ['Several devices at once', 'Once one device is connected, press Add a device above Send: the invite and a new join code are for one more, up to eight. Files and messages go to every device ticked in the list, and each one accepts or declines its own batch and can send back. Remove takes a device out of the room. The devices you add connect only to yours, never to each other, and each connection has its own security code.']
    ]
  },
  {
    number: '02',
    eyebrow: 'Rooms',
    title: 'What a room is and who controls it',
    intro: 'A room lives only in the server\'s memory. It holds the devices invited into it, and the device that created it is its owner.',
    items: [
      ['Create a room', 'Always makes a brand-new room with a fresh ID and join key.'],
      ['While you wait', 'The room stays open for as long as the tab is. If the other device drops out before connecting, or the link to the server blips, the room comes back and the invite you already sent keeps working.'],
      ['Leave room', 'Ends the session on this device and clears its temporary state. It does not delete a file the receiver already saved.'],
      ['Quick exit', 'At the top of the screen, or Esc twice. Leaves the room and puts a blank page in this one\'s place at once, so Back does not return to it. Nothing is asked first, so a transfer under way stops. The browser\'s own list of sites visited still has Ephera in it: use a private window to leave none.'],
      ['Room controls', 'Under Advanced. Shows the room ID and join key, and lets you create or join a room with values you type yourself.'],
      ['Change the join key', 'Owner only. Older invites stop letting anyone in, so share a new one afterwards.'],
      ['Close room for everyone', 'Owner only. Removes the room for both devices at once.'],
      ['If the owner leaves', 'In a room of two, ownership passes to the device that is still in it. A room the owner has added devices to waits for its owner instead, and stays its own when it comes back.']
    ]
  },
  {
    number: '03',
    eyebrow: 'Receiving',
    title: 'Three ways to receive',
    intro: 'Nothing is written anywhere until the person receiving makes a clear choice.',
    items: [
      ['Save to a folder', 'Asks the browser for a folder and writes each file into it as it arrives, without holding it in memory. Folders keep their layout. A file with the same name as an existing one is saved under a new name instead of overwriting it.'],
      ['Download when finished', 'For browsers that cannot write into a folder, and for phones. The file is collected in the tab\'s memory and then offered as an ordinary download. Save again repeats the download; Remove frees the memory. Everything held is released when you leave the room.'],
      ['Size limit in download mode', 'Shown on the button and sized to the device. A file that does not fit is refused before it starts, and the sender is told why.'],
      ['One zip for a batch', 'Shown with Download when finished. Ticked, a batch of several files downloads once, as one zip, when its last file is complete, named after their folder or files.zip. It takes no more memory than the files do. On a phone, leave it unticked if photos should go straight into the gallery.'],
      ['Test only', 'Receives and verifies the files, then keeps nothing. Handy for checking that two devices can reach each other.'],
      ['Ask me before each batch of files', 'Ticked at first. Each batch the other device sends shows its names, sizes and pictures here before anything of it is sent: Accept lets in exactly those files, Decline refuses them, and the sender is told. Untick it to take every batch once you have chosen how to receive.'],
      ['Sound and vibration when something arrives', 'Ticked at first. While Ephera is in the background, a short chime plays and the tab counts what arrived, as in (2) Ephera, until you come back; a phone with Ephera open on screen vibrates. A device connecting, a batch waiting for an answer, a message, and files received or delivered all count.'],
      ['Pop-ups while Ephera is in the background', 'On computers, once the browser allows them. A pop-up says only what kind of thing arrived, never a file name, a message or who sent it, as the system may keep it; it closes when you come back. Phones show pop-ups only for sites that install a part of themselves on the device, which Ephera never does.'],
      ['Fingerprints', 'Each file gets a fingerprint, worked out on both devices. Same on both devices means what arrived is exactly what was sent; a copy that differs is shown as different on both screens.'],
      ['Seen once', 'A photo, video, recording or text sent with Show only, or a message sent to read once, arrives with no name and nothing to download. See, Play or Read shows it once, and closing it lets it go for good. A screenshot cannot be prevented.'],
      ['Files that are not what they say', 'A program named like a document, photo or video, a double ending such as .pdf.exe, or a name turned around with hidden characters is pointed out on the offer, before you accept, and on its row. In download mode it waits until you press Save anyway.'],
      ['Stop', 'Every incoming row can be stopped. The sender is told and stops sending; a partial file is never reported as received.'],
      ['A slow device is fine', 'The receiver tells the sender how quickly it can take data, so a slow disk or a slow phone slows the transfer down instead of breaking it.']
    ]
  },
  {
    number: '04',
    eyebrow: 'Sending',
    title: 'Files, folders, and what unlocks Send',
    intro: 'You can choose files at any point. Send unlocks when the other side is ready for them.',
    items: [
      ['Choose files', 'Selects one or many files. Each one is its own transfer, so one failing never pretends the rest failed too.'],
      ['Choose a folder', 'Selects every file inside a folder and keeps the folder layout. Browsers that cannot report the layout send the files flat instead.'],
      ['Dropping files', 'Drop files or folders anywhere on the page, or tap the Send box to open the file picker. A new selection replaces the previous one.'],
      ['Location in photos and videos', 'Phones and cameras record where a photo or video was taken inside the file. With Remove location ticked, as it is each time the page opens, Ephera blanks those few bytes before sending; the picture, its size and everything else in it stay exactly as they were. The line under the buttons says how many of the chosen files had a location. Untick it to send them as they are.'],
      ['Other hidden details', 'With Remove other hidden details ticked, the camera, names, dates and edit history go too: from photos and videos, and from PDF, Word, Excel, PowerPoint and OpenDocument files. Untick it to send them as they are.'],
      ['Show only', 'For photos (JPEG, PNG, GIF and WebP), videos (MP4, WebM and MOV), recordings (MP3, M4A, AAC, Ogg, WAV and FLAC) and texts (.txt, .md, .csv and .log): the other device can see, hear or read each one once and gets no copy. Up to ten at a time and 200 MB in all: photos up to 25 MB each, videos and recordings up to 100 MB, texts up to 1 MB.'],
      ['When Send unlocks', 'Both devices are connected and run compatible versions, the passphrases match, and at least one file is chosen. The receiver can choose how to receive before or after you press Send. The line under Send names whatever is still missing.'],
      ['Sending priority', 'Under Advanced, from 1 to 10. When several files move at once, a higher value gets more turns. It does not make the connection itself faster.'],
      ['Cancel', 'Stops that file for good and tells the other device. A cancelled file does not continue; choose it again to send it from the first byte.'],
      ['Pause', 'Beside the line at the top while files move. It holds everything this device sends and receives, with nothing lost and nothing timing out, and the other device reads Paused by and this device\'s name. Continue carries on from where each file stood.'],
      ['Speed limit', 'Above the list of transfers. Keeps a large transfer from taking the whole connection, so calls and browsing stay smooth. It applies to sending and receiving, changes running transfers at once, and is forgotten with the page.'],
      ['Waiting for the other device to accept', 'Shown on a batch until the other device answers. Cancel takes the offer back, and Declined means the other device refused it; either way nothing was sent. A dropped connection does not lose an offer: it is answered once the two devices are connected again.'],
      ['Delivered', 'After the last byte, the receiver reports what it did: saved, downloaded or discarded. Only then does the row say Delivered.'],
      ['Messages', 'Type or paste text or a link under Live and press Send message, or Ctrl+Enter. It goes as soon as the devices are connected, even before the other one has chosen how to receive files, and is shown there with Copy, and Open link when it is a web address. A message is never saved. Tick Read once and it is gone from their screen when they close it.'],
      ['Show my screen', 'Under Live, on a computer, once a device is connected; any device can watch. Choose a screen, a window or a tab, and the other device is asked first: nothing is sent until it presses Watch, and it can stop watching at any moment. In Chrome and Edge its sound can go too: tick it where the browser asks what to share, and the other device can turn it off. Nothing of it is recorded. A phone\'s browser cannot show its screen live, so on a phone Send a screen recording sends one made with its own recorder, to be seen once.'],
      ['Talk live', 'Under Live, once a device is connected, on a phone or a computer. The other device rings, and nothing is sent until it presses Answer; a call nobody answers stops after 45 seconds. It starts with voice: Mute, Camera on and, with two cameras, Switch camera are at hand, and Hang up ends it. Tick several devices first and it calls them all, so that everyone hears and sees everyone. Voices and pictures then go through the device that made the room, which can bring in another device or take one out at any time. Nothing of a call is recorded.'],
      ['Sealed file', 'On the first screen, with no room needed. Seal files locks them with seven words made for them, into one .ephera file to send any way you like: a chat, an email, a USB stick. Send the words another way. Open a sealed file takes the file and its seven words, in Ephera on any device. Both happen on the device: no server sees the file or the words, and lost words cannot be found again.'],
      ['Sealed note', 'On the first screen too. Seal a note locks a few lines of text with seven words into a link: the note travels inside the link, after the #, which browsers never send to a server, so it is kept nowhere. Send the link one way and the words another. Opening the link asks for the words, and Open a note takes a link that came as text. The link cannot delete itself once read: anyone with it and the words can open it again.'],
      ['Camera or voice', 'Take a photo, record a video or a voice note in the page, and it joins the files to send. It is never saved to the gallery, and a photo made here has no location or device details. A photo never turns the microphone on.'],
      ['Black out or crop', 'Shown when photos are chosen. Drag over anything to cover it with solid black, or crop, one photo after another; Done puts the edited copies in their place. Tick Send smaller copies for photos at most 2,048 pixels across. It all happens on your device.'],
      ['Hide file names', 'Files go as photo-1.jpg, video-1.mp4, file-1.pdf and so on, keeping only the ending a device needs to open them. A folder keeps its names, which are its layout.'],
      ['Paste', 'Pasting a screenshot, or files copied elsewhere, chooses them for sending as if they had been dropped.'],
      ['Speed and time left', 'While files move, the line at the top also says how fast they are going and about how long is left. Pictures show a small thumbnail on both devices.']
    ]
  },
  {
    number: '05',
    eyebrow: 'Security',
    title: 'The passphrase and what it protects',
    intro: 'WebRTC already encrypts the connection. Ephera adds its own AES-256-GCM encryption to every chunk, with keys from the passphrase and, on current browsers, a quantum-safe exchange. That protection does not depend on the server being honest.',
    items: [
      ['Automatic passphrase', 'Creating a room generates a random passphrase. It is shown in the Passphrase card: Show reveals it, Copy copies it, Share opens the share sheet.'],
      ['Both sides must match', 'The two devices prove to each other that they hold the same passphrase without sending it. Until they do, the Verify step stays open and Send stays locked.'],
      ['More passphrase options', 'Make a new passphrase replaces it. Remove passphrase switches this device to no passphrase. Either change has to be matched on the other device.'],
      ['No silent downgrade', 'If one device has a passphrase and the other does not, nothing is sent. Ephera never falls back to unencrypted on its own.'],
      ['Memory only', 'Ephera never stores the passphrase. Leaving the room or closing the tab clears it, so keep your own way of reaching the other person until the transfer is done.'],
      ['Clipboard and chat history', 'Copying puts the passphrase on the clipboard, and sending it puts it in a chat. Treat both as places where a secret can linger.'],
      ['Quantum-safe keys', 'On current browsers the two devices also agree their keys with ML\u2011KEM\u2011768, which is built to withstand quantum computers, and the security card says Quantum-safe. With an older browser on either side, the passphrase protects the files alone.'],
      ['The invite link\'s own check', 'A device that opens an invite link checks the connection with the link\'s secret before anything is sent. If it does not match, both screens say so and the connection ends. The secret never reaches the server.'],
      ['Security code', 'Once connected, both screens show the same eight characters, worked out from the connection itself. If the codes match, nobody is in between. Show as QR code and Scan theirs let the cameras compare the whole code, which is stronger still. It matters most for nearby devices, which have no passphrase. On a call, read the same code as four words; they are not a secret and are safe to say aloud.']
    ]
  },
  {
    number: '06',
    eyebrow: 'Network',
    title: 'Connecting, and what to do when it will not',
    intro: 'Most people never need these settings. They live under Advanced, in Network.',
    items: [
      ['Built-in STUN', 'Helps the two browsers discover a direct route through ordinary routers. It only exchanges addresses and never sees a file.'],
      ['When the devices cannot connect directly', 'Strict firewalls, VPNs and some mobile carriers block direct connections. After a few seconds Ephera then carries the connection through its own relay, sealed so that the relay cannot read it, and the pill at the top says Connected through a relay. Files, messages, calls and screens all go that way, with smaller pictures. If even that fails, Ephera says so, and the room stays open so the other device can try again from a different network.'],
      ['ICE servers (JSON)', 'Accepts an RTCIceServer JSON array. Invalid JSON is rejected. A change applies to the next connection, not to one that is already open.'],
      ['Only connect through a relay', 'Forces every connection through a relay: a TURN server you add here, or else Ephera\'s own relay.'],
      ['Include this network setup in the invite link', 'Copies your network settings into the invite. Leave it off unless the other device really needs them, because anyone who has the link can read them, a relay password too.'],
      ['Hide my address', 'On the first screen. Everything then goes through Ephera\'s relay, so the other device sees the relay\'s address in place of yours. The relay cannot read what it carries, though like the rooms it sees the addresses of both devices.'],
      ['Tor Browser', 'Tor Browser turns off direct connections, so Ephera carries everything through its own relay, sealed end to end, and the room server sees a Tor address in place of yours. Use the Standard or Safer security level: Safest turns off the scripts Ephera runs on. Nearby devices stay off in Tor, where many people share each address. You can watch a screen there, but Tor Browser gives no page the microphone, the camera or the screen, so you cannot talk live or show your own.'],
      ['If the server link drops', 'Once the two devices are connected, losing the server does not interrupt a transfer. Ephera reconnects in the background.']
    ]
  },
  {
    number: '07',
    eyebrow: 'Advanced',
    title: 'What the extra panels are for',
    intro: 'Everything under Advanced describes the session in this tab. None of it is an account or a server-side history.',
    items: [
      ['Check a file\'s fingerprint', 'Choose any file to see its fingerprint, with no room and nothing sent, and paste another to compare: all 64 characters, or the first 16 as the transfers show them. For a file that came another way, or a download published with its SHA-256.'],
      ['The status pill', 'At the top of the screen: not connected, waiting, connecting, or connected, whether the connection is direct or goes through a relay, and whether a passphrase is protecting the session.'],
      ['Browser check', 'Reports whether this browser has a secure page, folder saving, direct connections and clipboard access. Everything has a fallback: without direct connections, as in Tor Browser, Ephera\'s relay carries everything.'],
      ['Connection details', 'The raw state of signaling, the direct channel, readiness, encryption and room role. Show live connection statistics adds numbers from the browser, with addresses and ports left out on purpose.'],
      ['Transfer log for this session', 'Groups what was sent and received into active, complete and needs-attention. Clear finished entries removes the settled ones and keeps anything still moving.'],
      ['Activity', 'A running list of what this tab did. Search it, filter it by kind, copy it, or save it as text or JSON.'],
      ['Where it lives', 'All of this is held in the tab\'s memory and is gone when the tab closes, or when an unused page clears itself after ten minutes. Ephera has no account, no transfer history and no server-side copy.']
    ]
  },
  {
    number: '08',
    eyebrow: 'End states',
    title: 'Success, failure, retry, and cleanup',
    intro: 'A clear ending is part of a safe transfer. Ephera does not blur "started" into "delivered".',
    items: [
      ['Delivered', 'The receiver confirmed it has the complete file. The line under it says what the receiver did with it: saved it to its folder, or offered it as a download in its browser.'],
      ['Delivered in test mode', 'The receiver took the whole file and kept nothing. That is success for a test, not proof of a saved copy.'],
      ['Refused', 'The file was too large for the receiver\'s download mode. Nothing was kept. Ask them to switch to Save to a folder.'],
      ['Declined', 'The other device declined the batch. Nothing was sent.'],
      ['Stopped or disconnected', 'A file that is stopped ends as a failure, with a message saying what happened. A dropped connection pauses its files instead, and they continue once the two devices are connected again. Nothing is left pretending to run.'],
      ['Retry', 'Connect again if needed, let the receiver choose how to receive, choose the file again, and send. Only a file cut off by a dropped connection continues by itself, while both tabs stay open; anything else starts again from the first byte.'],
      ['Cleared because nobody was using it', 'The page was left unused for ten minutes, so it left the room and cleared everything. Create or join a room again.'],
      ['Closing the page', 'Ends the session and frees everything it held. If a transfer is still running, the browser asks you to confirm first.']
    ]
  },
  {
    number: '09',
    eyebrow: 'App',
    title: 'Install Ephera as an app',
    intro: 'Optional. Installed, Ephera opens in a window of its own, straight to the dashboard, from an icon like any other app. It is the same Ephera: it needs the internet, updates itself with the website, and keeps nothing on the device.',
    items: [
      ['Windows, Mac and Linux', 'In Chrome or Edge, press Install app when it appears at the top of the page, or the install icon at the right of the address bar, or find Install Ephera in the browser\'s menu. Ephera then opens from the Start menu, the Dock or your list of apps.'],
      ['Android', 'In Chrome, open the browser\'s menu and choose Install app or Add to Home screen; Chrome may also offer it by itself. Ephera then sits with your other apps.'],
      ['iPhone and iPad', 'In Safari, press Share, then Add to Home Screen.'],
      ['Safari on a Mac', 'Choose File, then Add to Dock.'],
      ['Invites still work', 'An invite link opens in the browser or, where the device offers it, in the app. Either way the other device needs nothing installed.'],
      ['Removing it', 'Uninstall it like any other app. There is nothing else to clean up: the app holds no files, rooms or history.']
    ]
  }
];

const fixes = [
  ['Send is grey', 'Read the line under Send. Usually the devices are not connected yet, the passphrases differ, or no file is chosen.'],
  ['"Save to a folder" is missing', 'This browser cannot write into folders. Choose Download when finished, or use Chrome or Edge on a computer for very large files.'],
  ['Could not join that room', 'Paste the whole invite exactly as it was sent, use the newest one if the join key was changed, and check that the room\'s creator still has their tab open.'],
  ['No room has that code', 'Check the digits with the other device. A code works once, and only while its room waits, so ask for a new one if it was already used.'],
  ['The join code did not match', 'The code typed was not the one shown, so nothing was sent and the room closed. Create a room again for a new code.'],
  ['The passphrases do not match', 'Both boxes must hold exactly the same text, every dash included. Press Show on both devices and compare.'],
  ['The camera does not start', 'Allow camera access when the browser asks, keep the whole code in view, or use QR from a picture or paste the invite instead.'],
  ['It never connects', 'Turn off any VPN and try a different network on one of the devices. Where networks block direct connections, Ephera\'s own relay carries the connection; it has a daily allowance, and on a day that is used up, such networks cannot connect until midnight UTC.'],
  ['Too large for download mode', 'Download mode holds the file in memory and has a limit. Remove finished downloads to free space, or switch to Save to a folder.'],
  ['The invite link did not match', 'The link was changed on the way, or someone tried to get in between. Nothing was sent. Ask for a new invite and open it again.'],
  ['A file is marked Careful', 'It is named like a document, photo or video but is a program. Save it only if you trust the person who sent it.'],
  ['Sent but not delivered', 'The bytes left, but the other device has not confirmed it kept them. Check with them before you close the tab or delete the original.']
];

const glossary = [
  ['Room', 'A temporary meeting place for browsers.'],
  ['Room ID', 'The name of that temporary room.'],
  ['Join key', 'The secret ticket needed to enter the room.'],
  ['Join code', 'A short row of digits that lets the other device in, once. The server sees only its first three.'],
  ['Signaling', 'The introduction service that helps two browsers find each other.'],
  ['P2P', 'Peer to peer: one browser talks directly to the other.'],
  ['STUN', 'A helper that lets browsers discover a direct route through routers.'],
  ['TURN', 'A relay of your own, tried before Ephera\'s on networks that block direct routes.'],
  ['Passphrase', 'The shared secret that encrypts files on top of the connection.'],
  ['Security code', 'Eight characters both screens show. The same on both means nobody is in between.'],
  ['Fingerprint', 'A short code worked out from a file\'s bytes. The same on both devices means the file arrived intact.'],
  ['Quantum-safe', 'Keys made in a way that even a future quantum computer could not break.'],
  ['Nearby devices', 'Devices on the same network with Ephera open, shown under names made up for the visit.'],
  ['Delivered', 'The receiver confirmed it has the complete file.'],
  ['Download mode', 'Collect the file in memory, then save it as a normal download.'],
  ['Test only', 'Receive and check the bytes without keeping a file.'],
  ['Transfer log', 'A summary of this session that disappears with the tab.']
];

function QuickStep({ step, index }) {
  return (
    <article className="how-step-card">
      <div className="how-step-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</div>
      <div className="how-step-content">
        <h3>{step.title}</h3>
        <p className="how-step-short">{step.short}</p>
        <ol className="how-detail-list">
          {step.details.map((detail, detailIndex) => (
            <li key={detail}>
              <span>{index + 1}.{detailIndex + 1}</span>
              <p>{detail}</p>
            </li>
          ))}
        </ol>
      </div>
    </article>
  );
}

function ManualChapter({ chapter }) {
  return (
    <details className="how-manual-card">
      <summary>
        <span className="how-manual-index">{chapter.number}</span>
        <span className="how-manual-heading">
          <span className="landing-kicker">{chapter.eyebrow}</span>
          <strong>{chapter.title}</strong>
        </span>
        <span className="how-manual-toggle" aria-hidden="true">+</span>
      </summary>
      <div className="how-manual-body">
        <p className="how-manual-intro">{chapter.intro}</p>
        <dl>
          {chapter.items.map(([term, description]) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>{description}</dd>
            </div>
          ))}
        </dl>
      </div>
    </details>
  );
}

export default function HowToUseSection({ onLaunchDashboard }) {
  const openGuide = () => {
    const guide = document.getElementById('how-full-guide');
    if (!guide) return;
    guide.open = true;
    guide.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <section id="how-to-use" className="landing-section landing-scroll-anchor how-to-section">
      <div className="landing-container">
        <div className="how-intro">
          <div data-reveal>
            <p className="landing-kicker">How it works</p>
            <h2 className="landing-title mt-4 max-w-[13ch]">Three steps, no sign-up.</h2>
            <p className="landing-body mt-6 max-w-[34rem]">
              Open Ephera on both devices: two phones, two computers or one of each. One makes a room, the other joins it, and files go straight across once both are ready. One device can send to up to eight others at once.
            </p>
            <div className="mt-8 flex flex-wrap gap-3">
              <button type="button" onClick={onLaunchDashboard} className="landing-button landing-button-primary">
                Start a transfer
              </button>
              <button type="button" onClick={openGuide} className="landing-button landing-button-secondary">
                Read the full guide
              </button>
            </div>
          </div>

          <ol className="how-steps how-steps-three">
            {threeSteps.map(([title, text], index) => (
              <li key={title} className="how-step-card" data-reveal>
                <span className="how-step-number" aria-hidden="true">{index + 1}</span>
                <div className="how-step-content">
                  <h3>{title}</h3>
                  <p className="how-step-plain">{text}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>

        <div className="how-know-grid">
          {goodToKnow.map(([icon, title, text]) => (
            <article key={title} className="landing-card" data-reveal>
              <Icon name={icon} />
              <h4>{title}</h4>
              <p>{text}</p>
            </article>
          ))}
        </div>

        <details id="how-full-guide" className="how-guide landing-scroll-anchor" data-reveal>
          <summary>
            <span className="how-manual-heading">
              <span className="landing-kicker">The full guide</span>
              <strong>Every step and every button, explained.</strong>
            </span>
            <span className="how-manual-toggle" aria-hidden="true">+</span>
          </summary>

          <div className="how-guide-body">
            <div className="how-section-heading how-guide-first-heading">
              <div id="how-quick-start" className="landing-scroll-anchor">
                <p className="landing-kicker">The careful first transfer</p>
                <h3>Follow these seven cards in order.</h3>
              </div>
              <p>Device A creates the room and is usually the sender. Device B joins and is usually the receiver. Files can go in either direction once both are connected.</p>
            </div>

            <div className="how-steps">
              {quickSteps.map((step, index) => (
                <QuickStep key={step.title} step={step} index={index} />
              ))}
            </div>

            <div className="how-section-heading how-manual-heading-block">
              <div>
                <p className="landing-kicker">Every control, explained</p>
                <h3>The complete feature manual.</h3>
              </div>
              <p>Open any chapter to see what each button does, when to use it, and what Ephera will never do behind your back.</p>
            </div>

            <div className="how-manual-grid">
              {manualChapters.map((chapter) => (
                <ManualChapter key={chapter.number} chapter={chapter} />
              ))}
            </div>

            <div className="how-section-heading">
              <div>
                <p className="landing-kicker">When something says no</p>
                <h3>Read the light. Fix one small thing.</h3>
              </div>
              <p>Ephera blocks unsafe or incomplete actions on purpose, and says why. A disabled button is protecting the transfer, not hiding it.</p>
            </div>

            <div className="how-fix-grid">
              {fixes.map(([problem, answer], index) => (
                <article key={problem}>
                  <span>{String(index + 1).padStart(2, '0')}</span>
                  <h4>{problem}</h4>
                  <p>{answer}</p>
                </article>
              ))}
            </div>

            <div className="how-glossary landing-panel-strong">
              <div className="how-glossary-intro">
                <p className="landing-kicker">Tiny dictionary</p>
                <h3>Words that sound harder than they are.</h3>
                <p>If a word on the screen feels technical, this is the plain-language version.</p>
              </div>
              <dl>
                {glossary.map(([term, meaning]) => (
                  <div key={term}>
                    <dt>{term}</dt>
                    <dd>{meaning}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
        </details>

        <div className="how-last-note" data-reveal>
          <div>
            <p className="landing-kicker">The one rule to remember</p>
            <p>Do not close either device until every file says Delivered on the sender's screen.</p>
          </div>
          <button type="button" onClick={onLaunchDashboard} className="landing-button landing-button-warm">
            Start a transfer
          </button>
        </div>
      </div>
    </section>
  );
}
