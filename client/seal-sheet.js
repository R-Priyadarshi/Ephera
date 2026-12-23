/**
 * EPHERA — Sealed files, on the page (Stage 45)
 *
 * The sheet that seals files and opens sealed ones; client/sealed.js does the sealing. It
 * needs no room, no other device and no server: nothing leaves the device but the file the
 * person saves. Where the browser can write straight to a file (Chrome and Edge on a
 * computer) the result is written as it is made, at any size; elsewhere it is held in this
 * tab's memory, within download mode's budget, and handed over as a download. Closing the
 * sheet lets go of everything it held: the files, the words and the result.
 */

import {
  HEADER_BYTES,
  SEAL_WORDS,
  SealedError,
  looksSealed,
  makeSealWords,
  openSealed,
  readSealWords,
  readSealed,
  sealFile,
  sealedHead,
} from './sealed.js';
import { DownloadBudgetExceededError, MemoryDownloadSink } from './download-sink.js';
import { makeZip, zipName } from './zip.js';

const SEALED_NAME = 'sealed.ephera';
// What sealing adds, at most: the header, the description and a tag for each MiB.
const SEAL_OVERHEAD = (size) => HEADER_BYTES + 1040 + 16 * (Math.floor(size / (1024 * 1024)) + 1);
// What a zip of these files adds, at most: two records for each and the end record, with
// room for a name made unique ("photo (2).jpg").
const ZIP_OVERHEAD = (files) => 22 + files.reduce((sum, file) => sum + 76 + 2 * (new TextEncoder().encode(file.name || 'file').length + 8), 0);
const HEAD_BYTES = 1024;

const OPEN_FAILED = Object.freeze({
  'not-sealed': 'This is not a sealed file from Ephera.',
  newer: 'This file was sealed by a newer Ephera: reload the page and try again.',
  damaged: 'This file is damaged, or was changed on the way. Ask for it again.',
  words: 'These words do not open this file. Check them, or ask for the file again: it may have been changed on the way.',
});

export class SealSheet {
  /**
   * `budget`: download mode's DownloadBudget. `copyText(text)`, `formatBytes(n)`,
   * `safeName(name)`: what the page already does. `warnFor(name, head)`: a warning when a
   * file is not what its name says, or ''. `download(url, name)`: starts a download.
   */
  constructor(root, { budget, copyText, formatBytes, safeName, warnFor, download, onState = () => {} }) {
    const $ = (id) => root.querySelector(`#${id}`);
    this.root = root;
    this.deps = { budget, copyText, formatBytes, safeName, warnFor, download };
    this.urls = new Set();
    this.onState = onState;
    this.modes = Array.from(root.querySelectorAll('input[name="seal-mode"]'));
    this.makeEl = $('seal-make');
    this.openEl = $('seal-open');
    this.input = $('seal-input');
    this.chosenEl = $('seal-chosen');
    this.wordsBox = $('seal-words-box');
    this.wordsEl = $('seal-words');
    this.copyBtn = $('seal-copy');
    this.newWordsBtn = $('seal-new-words');
    this.goBtn = $('seal-go');
    this.openInput = $('seal-open-input');
    this.openChosenEl = $('seal-open-chosen');
    this.openWordsInput = $('seal-open-words');
    this.openGoBtn = $('seal-open-go');
    this.progress = $('seal-progress');
    this.progressFill = $('seal-progress-fill');
    this.stateEl = $('seal-state');
    this.resultEl = $('seal-result');
    this.saveBtn = $('seal-save');
    this.closeBtn = $('seal-close');
    this.opener = null;
    this.reset();

    for (const input of this.modes) input.onchange = () => { if (input.checked) this.render(); };
    this.input.onchange = () => this.chooseFiles(Array.from(this.input.files || []));
    this.newWordsBtn.onclick = () => {
      this.words = makeSealWords();
      this.render();
    };
    this.copyBtn.onclick = () => {
      this.deps.copyText(this.words.join(' ')).then((ok) => {
        if (!ok) return;
        this.copyBtn.textContent = 'Copied';
        setTimeout(() => { this.copyBtn.textContent = 'Copy the words'; }, 2000);
      }).catch(() => {});
    };
    this.goBtn.onclick = () => { this.seal(); };
    this.openInput.onchange = () => { this.chooseSealed((this.openInput.files || [])[0] || null); };
    this.openWordsInput.oninput = () => {
      this.opened = null;
      if (!this.held) this.result = null;
      this.hintWords();
      this.render();
    };
    this.openWordsInput.onkeydown = (event) => {
      if (event.key === 'Enter' && !this.openGoBtn.disabled) this.openSealedFile();
    };
    this.openGoBtn.onclick = () => { this.openSealedFile(); };
    this.saveBtn.onclick = () => { this.save(); };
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

  show(opener, mode = 'seal') {
    if (this.isOpen) return;
    this.opener = opener || null;
    for (const input of this.modes) input.checked = input.value === mode;
    this.root.showModal();
    this.render();
    this.onState('open');
  }

  close() {
    if (!this.isOpen) return;
    this.reset();
    this.root.close();
    this.onState('closed');
    if (this.opener && this.opener.isConnected) this.opener.focus();
  }

  // Everything the sheet holds goes: the files, the words, a result kept for Save again.
  reset() {
    this.turn = (this.turn || 0) + 1;
    this.files = [];
    this.words = null;
    this.sealed = null;
    this.opened = null;
    this.busy = false;
    this.sealedDone = false;
    this.letGo();
    this.input.value = '';
    this.openInput.value = '';
    this.openWordsInput.value = '';
    this.setState('');
    this.setProgress(-1);
  }

  // A result held in memory for Save again is released, with every address made for it.
  letGo() {
    if (this.held) this.held.release();
    this.held = null;
    this.heldName = '';
    this.result = null;
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls.clear();
  }

  hand(blob, name) {
    const url = URL.createObjectURL(blob);
    this.urls.add(url);
    this.deps.download(url, name);
  }

  chooseFiles(files) {
    if (this.busy) return;
    this.letGo();
    this.files = files.filter((file) => file && Number.isFinite(file.size));
    // Words that sealed something are never used again.
    if (this.files.length && (!this.words || this.sealedDone)) this.words = makeSealWords();
    this.sealedDone = false;
    this.setState('');
    this.render();
  }

  async chooseSealed(file) {
    if (this.busy) return;
    this.letGo();
    this.sealed = null;
    this.opened = null;
    this.setState('');
    if (file) {
      // A choice made again, or the sheet closed, while this one was read: it is let go.
      const turn = ++this.turn;
      const head = new Uint8Array(await file.slice(0, 32).arrayBuffer().catch(() => new ArrayBuffer(0)));
      if (turn !== this.turn) return;
      if (looksSealed(head)) this.sealed = file;
      else this.setState(OPEN_FAILED['not-sealed'], 'warn');
    }
    this.render();
  }

  render() {
    const sealing = this.mode === 'seal';
    const { formatBytes } = this.deps;
    this.makeEl.hidden = !sealing;
    this.openEl.hidden = sealing;

    const size = this.files.reduce((sum, file) => sum + file.size, 0);
    this.chosenEl.textContent = this.files.length === 0
      ? 'No files chosen yet.'
      : `${this.files.length === 1 ? '1 file' : `${this.files.length} files`}, ${formatBytes(size)}${this.files.length > 1 ? ': sealed together, as one zip.' : '.'}`;
    this.wordsBox.hidden = !this.words || this.files.length === 0;
    this.wordsEl.textContent = this.words ? this.words.join(' ') : '';
    this.newWordsBtn.disabled = this.busy || this.sealedDone;
    this.goBtn.disabled = this.busy || this.files.length === 0 || this.sealedDone;
    this.input.disabled = this.busy;

    if (this.sealed) {
      // The file's own name stays as it is in every language.
      const name = document.createElement('span');
      name.translate = false;
      name.textContent = this.sealed.name || SEALED_NAME;
      this.openChosenEl.replaceChildren(name, `, ${formatBytes(this.sealed.size)}`);
    } else {
      this.openChosenEl.textContent = 'No sealed file chosen yet.';
    }
    const typed = readSealWords(this.openWordsInput.value);
    this.openGoBtn.disabled = this.busy || !this.sealed || typed.words.length !== SEAL_WORDS || typed.unknown.length > 0 || !!this.opened;
    this.openWordsInput.disabled = this.busy;
    this.openInput.disabled = this.busy;

    this.resultEl.hidden = !this.result;
    if (this.result) this.saveBtn.textContent = this.result.label;
    this.closeBtn.textContent = this.busy ? 'Stop' : 'Close';
  }

  // While the words are typed: a word not on the list, once it is finished, or too many.
  hintWords() {
    const value = this.openWordsInput.value;
    const typed = readSealWords(value);
    const finished = /[^a-z]$/i.test(value) ? typed.unknown : typed.unknown.filter((place) => place < typed.words.length);
    if (finished.length) this.setState(`Word ${finished[0]} is not one Ephera uses: check it.`, 'warn');
    else if (typed.words.length > SEAL_WORDS) this.setState(`That is ${typed.words.length} words: a sealed file has ${SEAL_WORDS}.`, 'warn');
    else this.setState('');
  }

  setState(text, tone = '') {
    this.stateTone = tone;
    this.stateEl.textContent = text;
    this.stateEl.classList.toggle('seal-state-warn', tone === 'warn');
    this.stateEl.classList.toggle('seal-state-ok', tone === 'ok');
  }

  setProgress(fraction) {
    if (!(fraction >= 0)) {
      this.progress.hidden = true;
      this.progressFill.style.width = '0%';
      return;
    }
    const pct = Math.min(100, Math.floor(fraction * 100));
    this.progress.hidden = false;
    this.progress.setAttribute('aria-valuenow', String(pct));
    this.progressFill.style.width = `${pct}%`;
  }

  /**
   * Where the result goes: a file the person picks, written as it is made, or else this
   * tab's memory. { write, finish, abort }; null when the person cancelled the picker.
   */
  async target(name, size, { sealed = false } = {}) {
    if (typeof window.showSaveFilePicker === 'function') {
      let handle = null;
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: name,
          startIn: 'downloads',
          ...(sealed ? { types: [{ description: 'Sealed file', accept: { 'application/octet-stream': ['.ephera'] } }] } : null),
        });
      } catch (err) {
        if (err && err.name === 'AbortError') return null;
        handle = null;
      }
      if (handle) {
        const writable = await handle.createWritable();
        return {
          write: (bytes) => writable.write(bytes),
          finish: async () => {
            await writable.close();
            return { saved: true };
          },
          abort: () => writable.abort().catch(() => {}),
        };
      }
    }
    const { budget } = this.deps;
    if (!budget.canHold(size)) {
      throw new RangeError(this.tooLarge());
    }
    const sink = new MemoryDownloadSink(budget);
    return {
      write: (bytes) => sink.write(bytes),
      finish: async () => ({ held: sink.finish(sealed ? 'application/octet-stream' : '') }),
      abort: () => sink.abort(),
    };
  }

  tooLarge() {
    return `Too large for this browser to hold: at most ${this.deps.formatBytes(this.deps.budget.freeBytes)} at once. Chrome or Edge on a computer can save any size.`;
  }

  // What went wrong, in a line.
  failure(err, otherwise) {
    if (err instanceof RangeError) return err.message;
    if (err instanceof DownloadBudgetExceededError) return this.tooLarge();
    if (err instanceof SealedError) return OPEN_FAILED[err.code];
    return otherwise;
  }

  // The finished result: saved to a file, or held and downloaded, with Save again.
  finished(done, name) {
    this.result = null;
    if (done.held) {
      this.held = done.held;
      this.heldName = name;
      this.hand(this.held.blob, name);
      this.result = { label: 'Save again' };
    }
  }

  async seal() {
    if (this.busy || this.files.length === 0 || !this.words) return;
    const turn = this.turn;
    const files = this.files.slice();
    const words = this.words.slice();
    const size = files.reduce((sum, file) => sum + file.size, 0);
    this.busy = true;
    this.render();
    let out = null;
    try {
      // The picker first, while the press still counts as the person's own.
      const whole = size + (files.length > 1 ? ZIP_OVERHEAD(files) : 0);
      out = await this.target(SEALED_NAME, whole + SEAL_OVERHEAD(whole), { sealed: true });
      if (!out) return;
      if (turn !== this.turn) return out.abort();
      this.setState('Sealing…');
      this.setProgress(0);
      const blob = files.length === 1
        ? files[0]
        : await makeZip(files.map((file) => ({ path: file.name || 'file', blob: file })), {
          onProgress: (read, total) => { if (turn === this.turn) this.setProgress(total ? read / total / 2 : 0); },
        });
      const name = files.length === 1 ? (files[0].name || 'file') : zipName(files.map((file) => file.name || 'file'));
      const half = files.length === 1 ? 0 : 0.5;
      const sealedBytes = await sealFile(blob, { name, type: files.length === 1 ? files[0].type : 'application/zip' }, words, (bytes) => out.write(bytes), {
        onProgress: (done, total) => { if (turn === this.turn) this.setProgress(half + (total ? done / total : 1) * (1 - half)); },
        stopped: () => turn !== this.turn,
      });
      const done = await out.finish();
      out = null;
      if (turn !== this.turn) {
        if (done.held) done.held.release();
        return;
      }
      this.finished(done, SEALED_NAME);
      this.sealedDone = true;
      this.setProgress(-1);
      this.setState(`Sealed: ${SEALED_NAME}, ${this.deps.formatBytes(sealedBytes)}. Send it any way you like, and the seven words another way.`, 'ok');
      this.onState('sealed');
    } catch (err) {
      if (out) out.abort();
      if (turn !== this.turn) return;
      this.setProgress(-1);
      this.setState(this.failure(err, 'The file could not be sealed. Nothing was saved.'), 'warn');
      this.onState('seal-failed');
    } finally {
      if (turn === this.turn) {
        this.busy = false;
        this.render();
      }
    }
  }

  async openSealedFile() {
    const typed = readSealWords(this.openWordsInput.value);
    if (this.busy || !this.sealed || typed.words.length !== SEAL_WORDS || typed.unknown.length) return;
    const turn = this.turn;
    const file = this.sealed;
    this.busy = true;
    this.setState('Checking the words…');
    this.render();
    try {
      const opened = await readSealed(file, typed.words);
      const head = await sealedHead(file, opened, HEAD_BYTES);
      if (turn !== this.turn) return;
      const name = this.deps.safeName(opened.name) || 'opened-file';
      const warning = this.deps.warnFor(name, head);
      this.opened = { ...opened, name, warning };
      this.result = { label: warning ? 'Save anyway' : 'Save' };
      this.setState(`Opened: “${name}”, ${this.deps.formatBytes(opened.size)}.${warning ? ` ${warning}` : ''}`, warning ? 'warn' : 'ok');
      this.onState('opened');
    } catch (err) {
      if (turn !== this.turn) return;
      this.setState(this.failure(err, OPEN_FAILED.damaged), 'warn');
      this.onState('open-failed');
    } finally {
      if (turn === this.turn) {
        this.busy = false;
        this.render();
      }
    }
  }

  // Save, or Save again: the opened file, or a sealed one held in memory.
  async save() {
    if (this.busy) return;
    if (this.held) {
      this.hand(this.held.blob, this.heldName);
      return;
    }
    const opened = this.opened;
    if (!opened || !this.sealed) return;
    const turn = this.turn;
    const file = this.sealed;
    this.busy = true;
    this.render();
    let out = null;
    try {
      out = await this.target(opened.name, opened.size);
      if (!out) return;
      if (turn !== this.turn) return out.abort();
      this.setState('Opening…');
      this.setProgress(0);
      await openSealed(file, opened, (bytes) => out.write(bytes), {
        onProgress: (done, total) => { if (turn === this.turn) this.setProgress(total ? done / total : 1); },
        stopped: () => turn !== this.turn,
      });
      const done = await out.finish();
      out = null;
      if (turn !== this.turn) {
        if (done.held) done.held.release();
        return;
      }
      this.finished(done, opened.name);
      this.setProgress(-1);
      this.setState(`Opened and saved: “${opened.name}”, ${this.deps.formatBytes(opened.size)}.`, 'ok');
      this.onState('saved');
    } catch (err) {
      if (out) out.abort();
      if (turn !== this.turn) return;
      this.setProgress(-1);
      this.setState(this.failure(err, OPEN_FAILED.damaged), 'warn');
      this.onState('open-failed');
    } finally {
      if (turn === this.turn) {
        this.busy = false;
        this.render();
      }
    }
  }
}
