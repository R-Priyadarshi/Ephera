// How Ephera compares with the usual ways of sending a file. Every cell is a plain fact about
// what each of them does, and the list after it says when something else is the better choice.
const OPTIONS = ['Ephera', 'Bluetooth', 'AirDrop, Quick Share', 'Upload links'];

const ROWS = [
  ['Works at any distance', ['yes', 'no', 'no', 'yes']],
  ['Phones and computers of any brand', ['yes', 'partly', 'partly', 'yes']],
  ['Fast, even for big files', ['yes', 'no', 'yes', 'partly']],
  ['No account or sign-up', ['yes', 'yes', 'yes', 'partly']],
  ['No copy kept on a server', ['yes', 'yes', 'yes', 'no']],
  ['Works without internet', ['no', 'yes', 'yes', 'no']],
  ['The other person can download it later', ['no', 'no', 'no', 'yes']]
];

const WORDS = { yes: 'Yes', no: 'No', partly: 'Partly' };

const betterElsewhere = [
  'One of the devices has no internet: Bluetooth, AirDrop or Quick Share.',
  'The other person will fetch the file later: an upload link.',
  'Two Apple devices side by side: AirDrop is a single tap.'
];

// A table. On a phone the question goes on a line of its own, above its four answers, so that
// the four columns fit. The roles keep it a table for screen readers that drop table semantics
// once the layout changes.
export default function CompareSection() {
  return (
    <section id="compare" className="landing-section landing-scroll-anchor">
      <div className="landing-container">
        <div className="grid gap-8 lg:grid-cols-12 lg:gap-10">
          <div className="lg:col-span-4">
            <p className="landing-kicker">Compared</p>
            <h2 id="compare-title" className="landing-title mt-4 max-w-[12ch]">How it compares.</h2>
            <p className="landing-copy-soft mt-6 max-w-[25rem]">
              Every way of sending a file is good at something. Here is where Ephera fits, and when something else is the better choice.
            </p>
          </div>

          <div className="grid gap-5 lg:col-span-8">
            <div className="landing-panel compare-panel">
              <table className="compare-table" role="table" aria-labelledby="compare-title">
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
                  {ROWS.map(([question, answers]) => (
                    <tr key={question} role="row">
                      <th role="rowheader" scope="row">{question}</th>
                      {answers.map((answer, index) => (
                        <td key={OPTIONS[index]} role="cell" data-answer={answer} data-ephera={index === 0 ? '' : undefined}>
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
              <p className="compare-note">
                Bluetooth sharing does not work with iPhones. AirDrop works between Apple devices, and Quick Share mostly between Android, Chromebooks and Windows. An upload link sends every file twice, up and then down, and many services ask for an account or an email address. Ephera goes as fast as the two connections allow.
              </p>
            </div>

            <article className="landing-panel-strong px-6 py-7 sm:px-7 sm:py-8">
              <p className="landing-kicker">When something else is better</p>
              <ul className="privacy-limits mt-5">
                {betterElsewhere.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </article>
          </div>
        </div>
      </div>
    </section>
  );
}
