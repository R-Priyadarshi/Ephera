// Stage 35: telling the person that something arrived while they were not looking at
// Ephera. A short sound and a count in the tab's title until they come back; on a computer, a
// pop-up as well if they allow it; on a phone, a vibration while the page is open. A phone's
// browser shows pop-ups only through a service worker, and Ephera installs none (it keeps
// nothing on the device), so a phone gets no pop-ups.
//
// No alert says what arrived or from whom. The system may keep pop-ups after the tab has
// gone, so they hold no names and no messages, and each closes once the person is back.

import { translate } from './i18n.js';

const TEXT = Object.freeze({
  connected: 'A device connected',
  offer: 'Files are waiting for your answer',
  message: 'A message arrived',
  // Stage 45: a photo, a video, a recording or a text to see once, and a screen to watch.
  'seen-once': 'Something arrived to see once',
  screen: 'A device wants to show you its screen',
  // Stage 46.
  call: 'A device wants to talk live',
  received: 'Files received',
  'not-received': 'Some files did not arrive',
  delivered: 'Files delivered',
  'not-delivered': 'Some files were not delivered',
});

// Two soft notes. However much arrives at once, one chime in this long.
const NOTES = [784, 1175];
const NOTE_GAP_S = 0.11;
const NOTE_S = 0.32;
const CHIME_EVERY_MS = 1500;
const VIBRATION = [90, 60, 90];

export class ArrivalAlerts {
  constructor({ win = globalThis.window, doc = globalThis.document, now = () => Date.now() } = {}) {
    this.win = win;
    this.doc = doc;
    this.now = now;
    this.title = doc.title;
    this.unseen = 0;
    this.sound = true;
    this.popups = false;
    this.popup = null;
    this.audio = null;
    this.used = false;
    this.lastChime = -Infinity;
    this.sleepTimer = null;

    const back = () => {
      if (this.looking()) this.seen();
    };
    doc.addEventListener('visibilitychange', back);
    win.addEventListener('focus', back);

    // A page may make a sound or vibrate only once it has been used. The sound is made ready
    // then, and kept asleep until it is needed.
    const used = (event) => {
      if (!event.isTrusted) return;
      win.removeEventListener('click', used, true);
      win.removeEventListener('keydown', used, true);
      this.used = true;
      if (this.sound) this.wakeSound();
    };
    win.addEventListener('click', used, true);
    win.addEventListener('keydown', used, true);
  }

  // Called from the person's own click on the tick box, so the sound can be made ready.
  setSound(on) {
    this.sound = !!on;
    if (this.sound && this.used) this.wakeSound();
  }

  looking() {
    return this.doc.visibilityState === 'visible' && this.doc.hasFocus();
  }

  // Computers only: a phone's browser shows pop-ups through a service worker alone.
  get popupsPossible() {
    const { Notification, navigator } = this.win;
    return typeof Notification === 'function' && !(navigator && navigator.userAgentData && navigator.userAgentData.mobile);
  }

  /** Tells of `kind` (a key of TEXT) as the moment allows. Returns what it did. */
  alert(kind) {
    const text = TEXT[kind];
    if (!text) return null;
    const done = { vibrated: false, counted: false, chimed: false, popup: false };
    // A phone on the table vibrates while Ephera is open on it.
    if (this.sound && this.used && this.doc.visibilityState === 'visible') done.vibrated = this.vibrate();
    if (this.looking()) return done;
    this.unseen += 1;
    this.doc.title = `(${this.unseen}) ${this.title}`;
    done.counted = true;
    if (this.sound) done.chimed = this.chime();
    if (this.popups) done.popup = this.showPopup(text);
    return done;
  }

  // The person is back: the count goes and so does the pop-up.
  seen() {
    if (this.unseen) {
      this.unseen = 0;
      this.doc.title = this.title;
    }
    this.closePopup();
  }

  vibrate() {
    const { navigator } = this.win;
    try {
      return !!(navigator && typeof navigator.vibrate === 'function' && navigator.vibrate(VIBRATION));
    } catch {
      return false;
    }
  }

  wakeSound() {
    const Context = this.win.AudioContext || this.win.webkitAudioContext;
    if (this.audio || typeof Context !== 'function') return;
    try {
      const audio = new Context();
      this.audio = audio;
      // Started inside the person's own tap or key press, as browsers require, then asleep.
      audio.resume().then(() => audio.suspend()).catch(() => {});
    } catch {
      this.audio = null;
    }
  }

  chime() {
    const audio = this.audio;
    const at = this.now();
    if (!audio || at - this.lastChime < CHIME_EVERY_MS) return false;
    this.lastChime = at;
    audio.resume().then(() => {
      const start = audio.currentTime + 0.02;
      NOTES.forEach((frequency, i) => {
        const from = start + i * NOTE_GAP_S;
        const tone = audio.createOscillator();
        const level = audio.createGain();
        tone.type = 'sine';
        tone.frequency.value = frequency;
        level.gain.setValueAtTime(0.0001, from);
        level.gain.exponentialRampToValueAtTime(0.12, from + 0.015);
        level.gain.exponentialRampToValueAtTime(0.0001, from + NOTE_S);
        tone.connect(level).connect(audio.destination);
        tone.start(from);
        tone.stop(from + NOTE_S);
      });
      clearTimeout(this.sleepTimer);
      this.sleepTimer = setTimeout(() => {
        audio.suspend().catch(() => {});
      }, Math.ceil((0.02 + NOTE_GAP_S * (NOTES.length - 1) + NOTE_S) * 1000) + 100);
    }).catch(() => {});
    return true;
  }

  showPopup(text) {
    const { Notification } = this.win;
    if (!this.popupsPossible || Notification.permission !== 'granted') return false;
    this.closePopup();
    try {
      // Silent: the chime is the sound, and none at all when sound is off.
      const popup = new Notification('Ephera', { body: translate(text), tag: 'ephera', icon: 'icon-192.png', silent: true });
      popup.onclick = () => {
        try { this.win.focus(); } catch {}
        popup.close();
      };
      this.popup = popup;
      return true;
    } catch {
      // A browser that shows pop-ups only through a service worker.
      this.popups = false;
      return false;
    }
  }

  closePopup() {
    if (!this.popup) return;
    try { this.popup.close(); } catch {}
    this.popup = null;
  }

  /**
   * Asks for pop-ups, from the person's own click. Returns 'granted', 'denied', 'default'
   * (the question was dismissed) or 'unsupported'.
   */
  async allowPopups() {
    if (!this.popupsPossible) return 'unsupported';
    const { Notification } = this.win;
    let answer = Notification.permission;
    if (answer === 'default') {
      try {
        answer = await Notification.requestPermission();
      } catch {
        answer = Notification.permission;
      }
    }
    if (answer !== 'granted') return answer === 'denied' ? 'denied' : 'default';
    this.popups = true;
    // The first shows what they look like, and that this browser can show them at all.
    return this.showPopup('Pop-ups are on. They never show names or messages.') ? 'granted' : 'unsupported';
  }

  stopPopups() {
    this.popups = false;
    this.closePopup();
  }
}
