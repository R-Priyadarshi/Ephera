import { Page, Person, Voice } from './Drawings';

// Three of the hero picture's four scenes (DeviceScene) on its two screens: a few messages, a
// video call and a screen being shown, in the words the app uses for them. Each is drawn once
// for both devices: `first` is the one that writes first, or shows its screen.

const MESSAGES = [
  'The contract is on its way.',
  'Got it. Reading it now.',
  'Look at page four.',
  'One line has to change.',
  'Let’s talk it through.',
  'Calling you now.'
];

export function Messages({ first }) {
  return (
    <>
      <p className="scene-title">Messages</p>
      <ul className="scene-messages">
        {MESSAGES.map((text, index) => (
          <li key={text} data-way={(index % 2 === 0) === first ? 'out' : 'in'}>{text}</li>
        ))}
      </ul>
      <p className="scene-field">Send a message</p>
    </>
  );
}

export function Call({ first, clock }) {
  const [them, me] = first ? ['ana', 'dev'] : ['dev', 'ana'];
  return (
    <>
      <div className="scene-video">
        <Person who={them} />
        <Voice who={them} />
        <div className="scene-self"><Person who={me} /></div>
      </div>
      <p className="scene-clock"><strong>Talking live</strong> <span translate="no">{clock}</span></p>
      <div className="scene-keys">
        <span>Mute</span>
        <span data-tone="end">Hang up</span>
      </div>
    </>
  );
}

export function Screen({ first }) {
  return (
    <>
      <p className="scene-title">{first ? 'Showing this screen' : 'The other device’s screen, live'}</p>
      <Page />
      <p className="scene-note">{first ? 'They see your screen now, live. Nothing of it is recorded.' : 'Live from the other device and never recorded.'}</p>
      <div className="scene-keys">
        {first ? <span data-tone="end">Stop showing my screen</span> : <><span>Full screen</span><span>Stop watching</span></>}
      </div>
    </>
  );
}
