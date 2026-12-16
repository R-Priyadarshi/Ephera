// Stage 35: alerts when something arrives (client/alerts.js), with the page, the browser's
// sound, vibration and pop-ups all stood in for.

import { ArrivalAlerts } from '../alerts.js';

function check(ok, message) {
  if (!ok) throw new Error(`FAIL: ${message}`);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

class Target {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  fire(type, untrusted = false) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn({ type, isTrusted: !untrusted });
  }

  count(type) {
    return this.listeners.get(type)?.size || 0;
  }
}

function world({ permission = 'default', answer = 'granted', mobile = false, popupsThrow = false, audio = true, vibrate = true } = {}) {
  const doc = new Target();
  doc.title = 'Ephera';
  doc.visibilityState = 'visible';
  doc.focused = true;
  doc.hasFocus = () => doc.focused;

  const win = new Target();
  const shown = [];
  win.vibrations = [];
  win.focused = 0;
  win.focus = () => { win.focused += 1; };
  win.navigator = { userAgentData: { mobile } };
  if (vibrate) win.navigator.vibrate = (pattern) => { win.vibrations.push(pattern); return true; };

  class Notification {
    constructor(title, options) {
      if (popupsThrow) throw new TypeError('Illegal constructor');
      this.title = title;
      this.options = options;
      this.closed = false;
      shown.push(this);
    }

    close() {
      this.closed = true;
    }

    static async requestPermission() {
      Notification.permission = answer;
      return answer;
    }
  }
  Notification.permission = permission;
  win.Notification = Notification;

  win.contexts = [];
  if (audio) {
    win.AudioContext = class {
      constructor() {
        this.state = 'suspended';
        this.currentTime = 0;
        this.destination = {};
        this.tones = [];
        win.contexts.push(this);
      }

      async resume() { this.state = 'running'; }

      async suspend() { this.state = 'suspended'; }

      createOscillator() {
        const tone = { frequency: {}, started: null, stopped: null };
        tone.connect = (node) => node;
        tone.start = (t) => { tone.started = t; };
        tone.stop = (t) => { tone.stopped = t; };
        this.tones.push(tone);
        return tone;
      }

      createGain() {
        const gain = { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } };
        gain.connect = (node) => node;
        return gain;
      }
    };
  }

  let clock = 10_000;
  const alerts = new ArrivalAlerts({ win, doc, now: () => clock });
  const away = () => { doc.visibilityState = 'hidden'; doc.focused = false; doc.fire('visibilitychange'); };
  const back = () => { doc.visibilityState = 'visible'; doc.focused = true; doc.fire('visibilitychange'); };
  const tick = (ms) => { clock += ms; };
  return { alerts, doc, win, shown, away, back, tick };
}

async function testCountAndChime() {
  const { alerts, doc, win, away, back, tick } = world();

  away();
  let done = alerts.alert('message');
  check(done.counted && doc.title === '(1) Ephera', 'a message while away counts in the title');
  check(!done.chimed && !done.vibrated && win.contexts.length === 0, 'nothing sounds before the page has been used');

  // A click made by a script is not the person's: the browser would not allow sound for it.
  win.fire('click', true);
  check(win.contexts.length === 0 && win.count('click') === 1, 'a scripted click is not a use of the page');

  // The first click makes the sound ready, and leaves it asleep.
  win.fire('click');
  await settle();
  check(win.contexts.length === 1 && win.contexts[0].state === 'suspended', 'the sound is made ready on the first click, asleep');
  check(win.count('click') === 0 && win.count('keydown') === 0, 'the first use is listened for once');

  done = alerts.alert('offer');
  await settle();
  const audio = win.contexts[0];
  check(done.chimed && audio.tones.length === 2, 'an offer while away chimes, two notes');
  check(doc.title === '(2) Ephera', 'the count goes up');
  check(!done.vibrated && win.vibrations.length === 0, 'a hidden page does not vibrate');

  done = alerts.alert('received');
  check(!done.chimed && doc.title === '(3) Ephera', 'one chime however much arrives at once, every arrival counted');
  tick(1600);
  done = alerts.alert('delivered');
  await settle();
  check(done.chimed && audio.tones.length === 4, 'a later arrival chimes again');

  back();
  check(doc.title === 'Ephera' && alerts.unseen === 0, 'coming back clears the count');
  await new Promise((resolve) => setTimeout(resolve, 700));
  check(audio.state === 'suspended', 'the sound goes back to sleep after the chime');
}

async function testLooking() {
  const { alerts, doc, win } = world();
  win.fire('keydown');
  await settle();

  let done = alerts.alert('message');
  check(!done.counted && !done.chimed && doc.title === 'Ephera', 'nothing is counted or sounded while the person is looking');
  check(done.vibrated && win.vibrations.length === 1, 'a phone on screen vibrates');

  // On screen in a window that is not in front: counted, and the chime plays.
  doc.focused = false;
  done = alerts.alert('connected');
  await settle();
  check(done.counted && done.chimed && done.vibrated, 'a window behind another is told everything');

  check(alerts.alert('a file name.jpg') === null, 'only known kinds of alert exist');
}

async function testSoundOff() {
  const { alerts, win, away } = world();
  win.fire('click');
  alerts.setSound(false);
  const done = alerts.alert('message');
  check(!done.vibrated && win.vibrations.length === 0, 'no vibration with sound off');
  away();
  const later = alerts.alert('message');
  await settle();
  check(later.counted && !later.chimed && win.contexts[0].tones.length === 0, 'with sound off the title still counts, silently');
  alerts.setSound(true);
  check(alerts.sound === true, 'sound comes back on');

  // No vibration and no sound in this browser: the count still works.
  const bare = world({ audio: false, vibrate: false });
  bare.win.fire('click');
  bare.away();
  const plain = bare.alerts.alert('offer');
  check(plain.counted && !plain.chimed && !plain.vibrated, 'a browser without sound or vibration still gets the count');
}

async function testPopups() {
  const { alerts, win, shown, away, back } = world();
  check(alerts.popupsPossible, 'a computer browser can show pop-ups');
  away();
  check(!alerts.alert('message').popup && shown.length === 0, 'no pop-up before the person allows them');

  back();
  check(await alerts.allowPopups() === 'granted', 'allowed from a click');
  check(shown.length === 1 && shown[0].options.body.includes('never show names'), 'the first pop-up says they are on, and what they hold');

  away();
  const done = alerts.alert('offer');
  check(done.popup && shown.length === 2, 'a pop-up while away');
  const popup = shown[1];
  check(shown[0].closed, 'one pop-up at a time');
  check(popup.title === 'Ephera' && popup.options.body === 'Files are waiting for your answer', 'the pop-up says only what kind of thing arrived');
  check(popup.options.tag === 'ephera' && popup.options.silent === true, 'pop-ups replace each other and make no sound of their own');

  back();
  check(popup.closed, 'coming back closes the pop-up');

  away();
  alerts.alert('message');
  shown[2].onclick();
  check(win.focused === 1 && shown[2].closed, 'clicking a pop-up brings Ephera to the front and closes it');

  // Taken back in the browser's settings during the visit: nothing is shown, nor claimed.
  win.Notification.permission = 'denied';
  const before = shown.length;
  check(!alerts.alert('message').popup && shown.length === before, 'no pop-up once the browser takes permission back');
  win.Notification.permission = 'granted';

  alerts.stopPopups();
  check(!alerts.alert('message').popup, 'no pop-ups once turned off');
}

async function testPopupsRefused() {
  check(await world({ answer: 'denied' }).alerts.allowPopups() === 'denied', 'a refusal is reported');
  check(await world({ answer: 'default' }).alerts.allowPopups() === 'default', 'a dismissed question is reported');
  check(await world({ permission: 'denied' }).alerts.allowPopups() === 'denied', 'pop-ups blocked in the browser are reported');

  const phone = world({ mobile: true });
  check(!phone.alerts.popupsPossible && await phone.alerts.allowPopups() === 'unsupported', 'a phone is not offered pop-ups');

  // A browser that shows pop-ups only through a service worker throws when asked for one.
  const strict = world({ popupsThrow: true });
  check(await strict.alerts.allowPopups() === 'unsupported' && strict.alerts.popups === false, 'a browser that cannot show one is found out on the first');

  const granted = world({ permission: 'granted' });
  granted.alerts.popups = true;
  granted.away();
  check(granted.alerts.alert('received').popup, 'pop-ups allowed on an earlier visit work at once');
}

export async function runAlertsTest() {
  console.log('--- STARTING ALERTS TEST ---');
  await testCountAndChime();
  await testLooking();
  await testSoundOff();
  await testPopups();
  await testPopupsRefused();
  console.log('--- ALERTS TEST PASSED ---');
}
