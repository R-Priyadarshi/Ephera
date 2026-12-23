/**
 * EPHERA — Sealed notes, on the page (Stage 46)
 *
 * The sheet that seals a short note into a link and opens one; client/sealed-note.js does the
 * sealing. It needs no room, no other device and no server: the note travels inside the link,
 * in the part a browser never sends anywhere. Closing the sheet lets go of the note, the
 * words and the link.
 */

import { SEAL_WORDS, makeSealWords, readSealWords } from './sealed.js';
import { NOTE_MAX_BYTES, noteLength, noteLink, openNote, readNoteLink, sealNote } from './sealed-note.js';

const OPEN_FAILED = Object.freeze({
  'not-sealed': 'This is not a sealed note from Ephera.',
  newer: 'This note was sealed by a newer Ephera: reload the page and try again.',
  damaged: 'This link is damaged or cut short. Ask for it again.',
  words: 'These words do not open this note. Check them, or ask for the link again: it may have been changed on the way.',
});

export class NoteSheet {
  /** `copyText(text)` copies and says whether it did; `origin` is this site's own. */
  constructor(root, { copyText, origin, onState = () => {} }) {
    const $ = (id) => root.querySelector(`#${id}`);
    this.root = root;
    this.copyText = copyText;
    this.origin = origin;
    this.onState = onState;
    this.modes = Array.from(root.querySelectorAll('input[name="note-mode"]'));
    this.makeEl = $('note-make');
    this.openEl = $('note-open');
    this.textLabel = $('note-text-label');
    this.textEl = $('note-text');
    this.roomEl = $('note-room');
    this.goBtn = $('note-go');
    this.madeEl = $('note-made');
    this.linkEl = $('note-link');
    this.copyLinkBtn = $('note-copy-link');
    this.shareBtn = $('note-share');
    this.wordsEl = $('note-words');
    this.copyWordsBtn = $('note-copy-words');
    this.againBtn = $('note-again');
    this.openCopyEl = $('note-open-copy');
    this.pasteBox = $('note-paste-box');
    this.pasteInput = $('note-paste');
    this.openWordsInput = $('note-open-words');
    this.openGoBtn = $('note-open-go');
    this.shownBox = $('note-shown-box');
    this.shownEl = $('note-shown');
    this.copyShownBtn = $('note-copy-shown');
    this.stateEl = $('note-state');
    this.closeBtn = $('note-close');
    this.opener = null;
    this.reset();

    for (const input of this.modes) {
      input.onchange = () => {
        if (!input.checked) return;
        this.setState('');
        this.render();
      };
    }
    this.textEl.oninput = () => this.render();
    this.goBtn.onclick = () => { this.seal(); };
    this.copyLinkBtn.onclick = () => this.copy(this.copyLinkBtn, this.link, 'Copy the link');
    this.copyWordsBtn.onclick = () => this.copy(this.copyWordsBtn, this.words ? this.words.join(' ') : '', 'Copy the words');
    this.copyShownBtn.onclick = () => this.copy(this.copyShownBtn, this.shown, 'Copy the note');
    this.shareBtn.onclick = () => {
      // The share sheet gets the link alone: no title or text that would say what it is.
      if (this.link) navigator.share({ url: this.link }).catch(() => {});
    };
    this.againBtn.onclick = () => {
      this.reset();
      this.render();
      this.textEl.focus();
    };
    this.pasteInput.oninput = () => {
      this.token = readNoteLink(this.pasteInput.value);
      this.shown = '';
      this.setState(this.pasteInput.value.trim() && !this.token ? 'That is not a link to a sealed note.' : '', 'warn');
      this.render();
    };
    this.openWordsInput.oninput = () => {
      this.shown = '';
      this.hintWords();
      this.render();
    };
    this.openWordsInput.onkeydown = (event) => {
      if (event.key === 'Enter' && !this.openGoBtn.disabled) this.open();
    };
    this.openGoBtn.onclick = () => { this.open(); };
    this.closeBtn.onclick = () => this.close();
    root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      // This Esc closes the sheet; it is not a quick exit.
      event.preventDefault();
      this.close();
    });
    root.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.close();
    });
  }

  get isOpen() {
    return this.root.open;
  }

  get mode() {
    const checked = this.modes.find((input) => input.checked);
    return checked ? checked.value : 'seal';
  }

  /** `token`: a note that came in this page's own link, to be opened with its words. */
  show(opener, mode = 'seal', token = '') {
    if (this.isOpen) this.reset();
    this.opener = opener || null;
    this.token = token;
    this.fromLink = !!token;
    for (const input of this.modes) input.checked = input.value === mode;
    if (!this.isOpen) this.root.showModal();
    this.render();
    (mode === 'open' ? (token ? this.openWordsInput : this.pasteInput) : this.textEl).focus();
    this.onState('open');
  }

  close() {
    if (!this.isOpen) return;
    // Off the page too, not only out of sight.
    this.reset();
    this.render();
    this.root.close();
    this.onState('closed');
    if (this.opener && this.opener.isConnected) this.opener.focus();
  }

  // Everything the sheet holds goes: the note, the link, the words, a note opened.
  reset() {
    this.turn = (this.turn || 0) + 1;
    this.busy = false;
    this.link = '';
    this.words = null;
    this.token = '';
    this.fromLink = false;
    this.shown = '';
    this.textEl.value = '';
    this.pasteInput.value = '';
    this.openWordsInput.value = '';
    this.setState('');
  }

  render() {
    const sealing = this.mode === 'seal';
    this.makeEl.hidden = !sealing;
    this.openEl.hidden = sealing;

    const made = !!this.link;
    const length = noteLength(this.textEl.value);
    this.textEl.hidden = made;
    this.textEl.disabled = this.busy;
    this.textLabel.hidden = made;
    this.roomEl.hidden = made;
    // Counted in bytes, which a letter of Hindi takes three of: shown as a share of the whole.
    if (length > NOTE_MAX_BYTES) this.roomEl.textContent = 'Too long for a link: shorten it, or seal it as a file instead.';
    else if (length > 0) this.roomEl.textContent = `${Math.ceil((length / NOTE_MAX_BYTES) * 100)}% of what a link can hold.`;
    else this.roomEl.textContent = 'A link holds a short note: a paragraph or so.';
    this.roomEl.classList.toggle('hint-warn', length > NOTE_MAX_BYTES);
    this.goBtn.hidden = made;
    this.goBtn.disabled = this.busy || !this.textEl.value.trim() || length > NOTE_MAX_BYTES;
    this.madeEl.hidden = !made;
    this.linkEl.textContent = this.link;
    this.wordsEl.textContent = this.words ? this.words.join(' ') : '';
    this.shareBtn.hidden = !(made && typeof navigator.share === 'function' && (!navigator.canShare || navigator.canShare({ url: this.link })));

    this.openCopyEl.textContent = this.fromLink
      ? 'A sealed note was sent to you. Type its seven words to read it.'
      : 'Paste the link you were sent, then type its seven words.';
    this.pasteBox.hidden = this.fromLink;
    this.pasteInput.disabled = this.busy;
    const typed = readSealWords(this.openWordsInput.value);
    this.openWordsInput.disabled = this.busy;
    this.openGoBtn.disabled = this.busy || !this.token || typed.words.length !== SEAL_WORDS || typed.unknown.length > 0 || !!this.shown;
    this.shownBox.hidden = !this.shown;
    this.shownEl.textContent = this.shown;
  }

  // While the words are typed: a word not on the list, once it is finished, or too many.
  hintWords() {
    const value = this.openWordsInput.value;
    const typed = readSealWords(value);
    const finished = /[^a-z]$/i.test(value) ? typed.unknown : typed.unknown.filter((place) => place < typed.words.length);
    if (finished.length) this.setState(`Word ${finished[0]} is not one Ephera uses: check it.`, 'warn');
    else if (typed.words.length > SEAL_WORDS) this.setState(`That is ${typed.words.length} words: a sealed note has ${SEAL_WORDS}.`, 'warn');
    else this.setState('');
  }

  setState(text, tone = '') {
    this.stateEl.textContent = text;
    this.stateEl.classList.toggle('seal-state-warn', !!text && tone === 'warn');
    this.stateEl.classList.toggle('seal-state-ok', !!text && tone === 'ok');
  }

  copy(button, text, label) {
    if (!text) return;
    this.copyText(text).then((ok) => {
      if (!ok) return;
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = label; }, 2000);
    }).catch(() => {});
  }

  async seal() {
    const text = this.textEl.value;
    if (this.busy || !text.trim() || noteLength(text) > NOTE_MAX_BYTES) return;
    const turn = this.turn;
    const words = makeSealWords();
    this.busy = true;
    this.setState('Sealing…');
    this.render();
    try {
      const token = await sealNote(text, words);
      if (turn !== this.turn) return;
      this.words = words;
      this.link = noteLink(this.origin, token);
      // The note is in the link now, and nowhere else on the page.
      this.textEl.value = '';
      this.setState('Sealed. Send the link any way you like, and the seven words another way.', 'ok');
      this.onState('sealed');
    } catch {
      if (turn !== this.turn) return;
      this.setState('The note could not be sealed.', 'warn');
    } finally {
      if (turn === this.turn) {
        this.busy = false;
        this.render();
      }
    }
  }

  async open() {
    const typed = readSealWords(this.openWordsInput.value);
    if (this.busy || !this.token || typed.words.length !== SEAL_WORDS || typed.unknown.length) return;
    const turn = this.turn;
    this.busy = true;
    this.setState('Checking the words…');
    this.render();
    try {
      const text = await openNote(this.token, typed.words);
      if (turn !== this.turn) return;
      this.shown = text;
      this.setState('Opened.', 'ok');
      this.onState('opened');
    } catch (err) {
      if (turn !== this.turn) return;
      this.setState(OPEN_FAILED[err && err.code] || OPEN_FAILED.damaged, 'warn');
      this.onState('refused');
    } finally {
      if (turn === this.turn) {
        this.busy = false;
        this.render();
      }
    }
  }
}
