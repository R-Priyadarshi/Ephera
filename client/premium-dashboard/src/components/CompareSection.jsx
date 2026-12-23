import { useEffect, useRef, useState } from 'react';

// How Ephera compares with the best-known ways of sending a file. Every answer comes from each
// service's own website, help pages or code, checked on 18 December 2026; where a service does
// something only in some cases, the answer is Partly and the note under the table says which.
const OPTIONS = ['Ephera', 'LocalSend', 'PairDrop', 'Wormhole', 'WeTransfer', 'AirDrop', 'Quick Share'];

const ROWS = [
  ['Nothing to install, on any device', ['yes', 'partly', 'yes', 'yes', 'yes', 'no', 'no']],
  ['Phones and computers of any brand', ['yes', 'yes', 'yes', 'yes', 'yes', 'partly', 'partly']],
  ['Works at any distance', ['yes', 'no', 'yes', 'yes', 'yes', 'partly', 'partly']],
  ['No copy kept on a server', ['yes', 'yes', 'yes', 'partly', 'no', 'yes', 'partly']],
  ['Encrypted end to end', ['yes', 'yes', 'partly', 'yes', 'no', 'yes', 'yes']],
  ['No account or sign-up', ['yes', 'yes', 'yes', 'yes', 'no', 'yes', 'partly']],
  ['Works without internet', ['partly', 'yes', 'no', 'no', 'no', 'yes', 'yes']],
  ['The other person can download it later', ['partly', 'no', 'no', 'partly', 'yes', 'no', 'partly']]
];

const WORDS = { yes: 'Yes', no: 'No', partly: 'Partly' };

// Below 1024px the table is long, so it opens with the first few questions and a button for the
// rest. The page as served shows everything; the fold starts once the page has come to life, so
// a browser without JavaScript never loses the rows.
const FIRST_ROWS = 3;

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
        <div className="compare-head" data-reveal>
          <h2 id="compare-title" className="landing-title">How it compares.</h2>
          <p className="landing-copy-soft">
            Ephera next to the best-known ways of sending a file. Every answer comes from each service's own website and help pages, and the list below says when another one is the better choice.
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
          <p className="compare-note">
            Checked on 18 December 2026. LocalSend works between devices on the same network, with its app on both; its web version also needs both on one network. PairDrop's own FAQ says you have to trust its server. Wormhole keeps files up to 5 GB on its servers, encrypted, for 24 hours. WeTransfer's free plan keeps files for up to 3 days, encrypted on its servers but not end to end, and senders need an account. AirDrop has to start with the two devices close together, and reaches Android only on supported phones. Quick Share is direct when the devices are close; its QR-code route to iPhones goes through Google's servers for 24 hours. Without internet, Ephera connects two devices on the same Wi-Fi or hotspot, once it is open on both. For later, Ephera seals files with seven words, to send any way you like.
          </p>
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
