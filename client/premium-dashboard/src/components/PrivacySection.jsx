import HowAFileTravels from './HowAFileTravels';
import Icon from './Icon';

// What Ephera promises, in three groups, and where the promises end. Every line here is
// something the app does today; the limits say what it cannot do.
const groups = [
  {
    title: 'Nobody in between',
    icon: 'lock',
    items: [
      ['Encrypted end to end', 'Files travel encrypted from one browser to the other, with Ephera\'s own encryption on top of the browser\'s. A relay that carries them cannot read them.'],
      ['Quantum-safe', 'On current browsers the keys are also agreed with ML\u2011KEM\u2011768, so a recording made today stays closed even to a future quantum computer.'],
      ['Checked, not assumed', 'Each invite link carries a secret of its own that never reaches the server, and the two devices use it to prove nobody is in between. Both screens also show a security code the cameras can compare.'],
      ['Honest about the route', 'The page says whether the two devices are connected directly or through a relay.'],
      ['Works in Tor Browser', 'Tor Browser turns off direct connections, so Ephera\'s own relay carries everything, sealed end to end. The server then sees only a Tor address.'],
      ['Four words for a call', 'The security code also reads as four short words, to compare out loud. They are not a secret; the passphrase is.']
    ]
  },
  {
    title: 'Nothing left behind',
    icon: 'vanish',
    items: [
      ['Nothing stored', 'No upload, no account, no history, and no copy on a server. Nothing is kept in the browser either.'],
      ['Sealed from the server', 'It helps the two browsers find each other. Where a network blocks a direct route, it carries sealed pieces it cannot open, and it never learns a file name or the passphrase.'],
      ['Seen once', 'Send a photo, a video, a recording, a text or a message to be seen once: it is shown or played, never saved, and gone when it is closed.'],
      ['Sealed files and notes', 'Lock files, or a short note, with seven words and send them any way you like, with no room and no server. A note goes inside the link itself, in the part browsers never send. Without the words, nothing that carries them can open them.'],
      ['Clears itself', 'A page left unused for ten minutes warns you, then leaves the room and clears everything. Never during a transfer.'],
      ['Quick exit', 'One press, or Esc twice, leaves the room and blanks the tab at once, and Back does not bring it back.']
    ]
  },
  {
    title: 'Safe both ways',
    icon: 'both',
    items: [
      ['Hidden details removed', 'Before photos, videos, PDFs and Office files leave, Ephera takes out the location and the camera, names, dates and edit history inside them, unless you keep them.'],
      ['Your address, hidden', 'Tick Hide my address and the other device sees the relay\'s address in place of yours.'],
      ['A fingerprint for every file', 'Both screens show the same fingerprint when what arrived is exactly what was sent.'],
      ['Disguised files caught', 'A program dressed up as a photo or a document is pointed out before you accept it.'],
      ['Black out before sending', 'Cover a face, a name or a number with solid black, or crop, on your own device. Unlike a blur, nothing under it can be brought back.'],
      ['Your screen, when you choose', 'Show your screen live to a connected device. Nothing is sent until it presses Watch, you pick what it sees and hears, and Ephera records nothing of it. A phone, whose browser cannot show its screen live, sends a recording of it to be seen once.'],
      ['Talk live', 'Call one connected device or several, with voice or video. Each one rings first, the call is encrypted all the way, and nothing of it is recorded. Every packet of sound is the same size, so not even that hints at your words. No account, no phone number.']
    ]
  }
];

const limits = [
  'To send straight to a device, both need the page open at the same time: nothing waits on a server for later. A sealed file or note can go any other way instead.',
  'A sealed note\'s link cannot delete itself once read: anyone with the link and its seven words can open it again.',
  'If the connection drops, the file continues from where it stopped. If a tab is closed, an unfinished file has to be sent again from the start.',
  'To receive very large files, use Chrome or Edge on a computer: they save straight to a folder. Other browsers keep a file in memory until it is complete, up to a limit shown when you choose how to receive.',
  'Quantum-safe keys need a browser from about 2024 on. With an older one, the passphrase protects the files alone.',
  'Ephera\'s relay has a daily allowance that everyone shares, and a call or a screen uses it up much faster than a file. On a day that is used up, networks that need the relay cannot connect until midnight UTC.',
  'In Tor Browser you can watch a screen, but not talk live or show your own: it gives no page the microphone, the camera or the screen.',
  'Nothing can stop someone taking a screenshot of what they are shown.'
];

export default function PrivacySection() {
  return (
    <section id="trust" className="landing-section landing-scroll-anchor">
      <div className="landing-container">
        <div className="privacy-head" data-reveal>
          <p className="landing-kicker">Privacy</p>
          <h2 className="landing-title mt-4">Nobody in between. Nothing left behind.</h2>
          <p className="landing-body mt-6 max-w-[40rem]">
            Files, messages, calls and screens go from one device to the other, and that is all. Here is what protects them on the way, and where the limits are.
          </p>
        </div>

        <HowAFileTravels />

        <div className="privacy-groups">
          {groups.map((group) => (
            <div key={group.title} className="privacy-group landing-card" data-reveal>
              <div className="privacy-group-head">
                <Icon name={group.icon} />
                <h3>{group.title}</h3>
              </div>
              <dl>
                {group.items.map(([term, text]) => (
                  <div key={term}>
                    <dt>{term}</dt>
                    <dd>{text}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>

        <div className="privacy-limits-panel landing-card landing-card-warm" data-reveal>
          <p className="landing-kicker">Limits</p>
          <ul className="privacy-limits mt-5">
            {limits.map((limit) => (
              <li key={limit}>{limit}</li>
            ))}
          </ul>
          <p className="landing-card-title mt-7">Ephera carries what you send and say. It keeps none of it.</p>
        </div>
      </div>
    </section>
  );
}
