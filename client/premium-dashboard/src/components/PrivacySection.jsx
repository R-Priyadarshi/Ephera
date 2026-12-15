const promises = [
  [
    'Nothing is stored',
    'There is no upload and no copy on a server. A file exists on the two devices and nowhere else.'
  ],
  [
    'The server only introduces',
    'Ephera\'s server helps the two browsers find each other and then steps aside. It never receives a file, a file name or the passphrase.'
  ],
  [
    'Encrypted before it leaves',
    'A room made with an invite gets a passphrase. Files are encrypted with it on your device, on top of the encryption browsers already use, so nobody in between can read them. Nearby devices connect without one, and both screens show a security code: the same code means nobody is in between.'
  ],
  [
    'Honest about the route',
    'The two browsers connect directly whenever their networks allow it. When they do not, the files pass through a relay that forwards them encrypted and cannot read them, and the page tells you so.'
  ]
];

const limits = [
  'Both devices have to be online at the same time, with the page open. Nothing waits on a server for later.',
  'If the connection drops, the file continues from where it stopped. If a tab is closed, an unfinished file has to be sent again from the start.',
  'To receive very large files, use Chrome or Edge on a computer: they save straight to a folder. Other browsers keep a file in memory until it is complete, up to a limit shown when you choose how to receive.'
];

export default function PrivacySection() {
  return (
    <section id="trust" className="landing-section landing-scroll-anchor">
      <div className="landing-container">
        <div className="grid gap-8 lg:grid-cols-12 lg:gap-10">
          <div className="lg:col-span-4">
            <p className="landing-kicker">Privacy</p>
            <h2 className="landing-title mt-4 max-w-[12ch]">What happens to your files.</h2>
            <p className="landing-copy-soft mt-6 max-w-[25rem]">
              They go from one device to the other. That is all. Here is what that means, and where the limits are.
            </p>
          </div>

          <div className="grid gap-5 lg:col-span-8">
            <div className="grid gap-5 md:grid-cols-2">
              {promises.map(([title, text]) => (
                <article key={title} className="landing-panel px-6 py-7 sm:px-7">
                  <h3 className="landing-card-title">{title}</h3>
                  <p className="landing-copy-soft mt-4">{text}</p>
                </article>
              ))}
            </div>

            <article className="landing-panel-strong px-6 py-7 sm:px-7 sm:py-8">
              <p className="landing-kicker">Limits</p>
              <ul className="privacy-limits mt-5">
                {limits.map((limit) => (
                  <li key={limit}>{limit}</li>
                ))}
              </ul>
              <p className="landing-card-title mt-6">
                Ephera moves files. It does not keep them.
              </p>
            </article>
          </div>
        </div>
      </div>
    </section>
  );
}
