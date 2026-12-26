import { useEffect, useRef, useState } from 'react';

// How Ephera compares with the best-known ways of sending a file. Every answer comes from each
// service's own website, help pages or code, checked from 18 to 25 December 2026, and a
// question is here only if those answer it for all six. Where a service does something only in
// some cases, the answer is Partly and its note under the table says which. What else Ephera
// does is listed below them.
const OPTIONS = ['Ephera', 'LocalSend', 'PairDrop', 'Wormhole', 'WeTransfer', 'AirDrop', 'Quick Share'];

const ROWS = [
  ['Nothing to install, on any device', ['yes', 'partly', 'yes', 'yes', 'yes', 'no', 'no']],
  ['Voice and video calls', ['yes', 'no', 'no', 'no', 'no', 'no', 'no']],
  ['Show your screen live', ['partly', 'no', 'no', 'no', 'no', 'no', 'no']],
  ['Send messages, not only files', ['yes', 'yes', 'yes', 'no', 'partly', 'no', 'partly']],
  ['Any brand of phone or computer', ['yes', 'yes', 'yes', 'yes', 'yes', 'partly', 'partly']],
  ['Works at any distance', ['yes', 'no', 'yes', 'yes', 'yes', 'partly', 'partly']],
  ['No copy kept on a server', ['yes', 'yes', 'yes', 'partly', 'no', 'yes', 'partly']],
  ['Encrypted end to end', ['yes', 'yes', 'partly', 'yes', 'no', 'yes', 'yes']],
  ['No account or sign-up', ['yes', 'yes', 'yes', 'yes', 'no', 'yes', 'partly']],
  ['Works without internet', ['partly', 'yes', 'no', 'no', 'no', 'yes', 'yes']],
  ['Can be downloaded later', ['partly', 'no', 'no', 'partly', 'yes', 'no', 'partly']]
];

// What stands behind the answers.
const NOTES = [
  ['Ephera', 'A phone\'s browser cannot show its screen live, so there Ephera sends a recording of it. Without internet it connects two devices on the same Wi\u2011Fi or hotspot, once it is open on both. For later, it seals files with seven words.'],
  ['LocalSend', 'Works between devices on the same network, with its app on both. Its web version also needs both on one network.'],
  ['PairDrop', 'Its own FAQ says you have to trust its server.'],
  ['Wormhole', 'Keeps files up to 5 GB on its servers, encrypted, for 24 hours.'],
  ['WeTransfer', 'The free plan keeps files for up to 3 days, encrypted on its servers but not end to end, and senders need an account. A message can go with the files.'],
  ['AirDrop', 'Has to start with the two devices close together, and reaches Android only on supported phones.'],
  ['Quick Share', 'Direct when the devices are close. Its QR-code route to iPhones goes through Google\'s servers for 24 hours. Some phones can send copied text.']
];

const WORDS = { yes: 'Yes', no: 'No', partly: 'Partly' };

// Below 1024px the table is long, so it opens with the first few questions and a button for the
// rest. The page as served shows everything; the fold starts once the page has come to life, so
// a browser without JavaScript never loses the rows.
const FIRST_ROWS = 3;

// Everything Ephera does today, and nothing about the others.
const EVERYTHING = [
  ['Send', 'Files of any kind, photos, messages and links, to up to eight devices at once. Pause, a speed limit, one zip for a batch, and it picks up again after a dropped connection.'],
  ['Live', 'Voice and video calls with one device or several, and a screen, a window or a tab shown live, with its sound in Chrome and Edge.'],
  ['Made here', 'Take a photo, a video or a voice note that never reaches the gallery, and black out or crop a picture before it leaves.'],
  ['Seen once', 'Photos, videos, recordings and messages that the other person sees once, with nothing to download, and then they are gone from the screen.'],
  ['For later', 'A file or a note sealed on your device, to send any way you like and open later with its words.'],
  ['Private', 'Quantum-safe keys, a security code to check on both screens, the same fingerprint for every file, and Hide my address.'],
  ['Clean', 'Where a photo was taken and other hidden details come out before sending, file names can stay hidden, and disguised files are pointed out.'],
  ['Anywhere', 'In any current browser and in Tor Browser, by link, code or QR code, with devices nearby, and without internet on the same Wi\u2011Fi or hotspot.']
];

const betterElsewhere = [
  'No internet, and Ephera is not already open on both devices: AirDrop, Quick Share or LocalSend.',
  'The other person will download the file later: WeTransfer or Wormhole, which keep a copy for a while.',
  'Two Apple devices side by side: AirDrop is a single tap.'
];

// A table from 1024px. Below that each question is a block of its own, with a small card per
// service; each card then carries the service's name, which the table leaves to its header row.
// The roles keep it a table for screen readers that drop table semantics once the layout changes.
export default function CompareSection() {
  const [foldable, setFoldable] = useState(false);
  const [open, setOpen] = useState(false);
  const toggleRef = useRef(null);
  useEffect(() => setFoldable(true), []);

  const toggle = () => {
    // Folding moves the button up the page; keep it where the reader is looking.
    if (open) requestAnimationFrame(() => toggleRef.current?.scrollIntoView({ block: 'center' }));
    setOpen(!open);
  };

  return (
    <section id="compare" className="landing-section landing-scroll-anchor">
      <div className="landing-container">
        <div className="section-head" data-reveal>
          <p id="compare-title" className="landing-kicker">How it compares</p>
          <h2 className="landing-title mt-4">The only one here without a No.</h2>
          <p className="landing-body mt-6 max-w-[40rem]">
            {"Ephera next to the best-known ways of sending a file. Every answer comes from each service's own website and help pages, checked from 18\u00a0to\u00a025\u00a0December\u00a02026. Below it is everything Ephera does, and when another one is the better choice."}
          </p>
        </div>

        <div className="landing-card compare-panel" data-reveal>
          <table
            id="compare-table"
            className="compare-table"
            role="table"
            aria-labelledby="compare-title"
            data-folded={foldable && !open ? '' : undefined}
          >
            <thead role="rowgroup">
              <tr role="row">
                <td className="compare-corner" />
                {OPTIONS.map((option, index) => (
                  <th key={option} role="columnheader" scope="col" data-ephera={index === 0 ? '' : undefined}>
                    {option}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody role="rowgroup">
              {ROWS.map(([question, answers], rowIndex) => (
                <tr key={question} role="row" data-more={rowIndex >= FIRST_ROWS ? '' : undefined}>
                  <th role="rowheader" scope="row">{question}</th>
                  {answers.map((answer, index) => (
                    <td key={OPTIONS[index]} role="cell" data-answer={answer} data-ephera={index === 0 ? '' : undefined}>
                      <span className="compare-name">{OPTIONS[index]}</span>
                      <span className="compare-answer">
                        <i aria-hidden="true" />
                        {WORDS[answer]}
                      </span>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {foldable && (
            <button
              ref={toggleRef}
              type="button"
              className="landing-button landing-button-secondary compare-toggle"
              aria-controls="compare-table"
              aria-expanded={open}
              onClick={toggle}
            >
              {open ? 'Show fewer questions' : `Show all ${ROWS.length} questions`}
            </button>
          )}
          <dl className="compare-notes">
            {NOTES.map(([name, text]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
        </div>

        <div className="compare-all" data-reveal>
          <h3 className="landing-card-title">Everything Ephera does</h3>
          <dl className="fact-lines fact-lines-four">
            {EVERYTHING.map(([term, text]) => (
              <div key={term}>
                <dt>{term}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
        </div>

        <div className="compare-elsewhere" data-reveal>
          <h3 className="landing-card-title">When something else is better</h3>
          <ul className="privacy-limits mt-5">
            {betterElsewhere.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
