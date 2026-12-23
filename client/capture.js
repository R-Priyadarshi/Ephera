/**
 * EPHERA — Camera and voice (Stage 40).
 *
 * A photo, a video or a voice note made in the page and handed straight to the send list:
 * never saved to the device's gallery, or anywhere else. A photo is a frame of the camera
 * drawn to a canvas, which writes no location and no device details; a recording is what
 * the browser's MediaRecorder writes, which has none either.
 *
 * The camera and the microphone are on only while this is open, and only the one the mode
 * needs: a photo never asks for the microphone, a voice note never for the camera.
 */

import { canvasReadsBack } from './photo-edit.js';

const RECORDING_TYPES = Object.freeze({
  // MP4 first where the browser writes it: phones play it everywhere, WebM not always.
  video: ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'],
  voice: ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'],
});
const SHOOT_LABELS = Object.freeze({ photo: 'Take photo', video: 'Start recording', voice: 'Start recording' });
const PHOTO_QUALITY = 0.92;

export function captureSupported() {
  return !!(globalThis.navigator && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
}

function recordingType(mode) {
  if (typeof MediaRecorder === 'undefined') return null;
  return RECORDING_TYPES[mode].find((type) => MediaRecorder.isTypeSupported(type)) || '';
}

function fileEnding(type, mode) {
  if (type.includes('mp4')) return mode === 'voice' ? 'm4a' : 'mp4';
  return type.includes('ogg') ? 'ogg' : 'webm';
}

function elapsed(ms) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function refusal(error, mode) {
  const device = mode === 'voice' ? 'microphone' : (mode === 'video' ? 'camera and microphone' : 'camera');
  const name = error && error.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return `The browser was not allowed to use the ${device}. Allow it in the site’s settings, then choose again.`;
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return `This device has no ${device} the browser can use.`;
  if (name === 'NotReadableError') return `The ${device} is in use by another app. Close it there, then choose again.`;
  return `The ${device} could not be started.`;
}

/**
 * The dialog in index.html (#capture-view). `onFile(file)` receives each one made; `onState`
 * is told what happens, for the tests.
 */
export class Capture {
  constructor(root, { onFile, onState = () => {} }) {
    const $ = (id) => root.querySelector(`#${id}`);
    this.root = root;
    this.onFile = onFile;
    this.onState = onState;
    this.preview = $('capture-preview');
    this.still = $('capture-still');
    this.clip = $('capture-clip');
    this.sound = $('capture-sound');
    this.status = $('capture-status');
    this.shootBtn = $('capture-shoot');
    this.flipBtn = $('capture-flip');
    this.againBtn = $('capture-again');
    this.useBtn = $('capture-use');
    this.closeBtn = $('capture-close');
    this.modes = Array.from(root.querySelectorAll('input[name="capture-mode"]'));
    this.mode = 'photo';
    this.facing = 'environment';
    this.canFlip = false;
    this.stream = null;
    this.recorder = null;
    this.made = null;
    this.url = '';
    this.turn = 0;
    this.counts = { photo: 0, video: 0, voice: 0 };
    this.opener = null;
    this.timer = 0;

    for (const input of this.modes) {
      input.onchange = () => { if (input.checked) this.switchMode(input.value); };
    }
    this.shootBtn.onclick = () => this.shoot();
    this.flipBtn.onclick = () => {
      this.facing = this.facing === 'environment' ? 'user' : 'environment';
      this.start();
    };
    this.againBtn.onclick = () => this.again();
    this.useBtn.onclick = () => this.use();
    this.closeBtn.onclick = () => this.close();
    root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      // This Esc closes the camera; it is not a quick exit.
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

  open(opener) {
    if (this.isOpen) return;
    this.opener = opener || null;
    this.root.showModal();
    const checked = this.modes.find((input) => input.checked);
    this.mode = checked ? checked.value : 'photo';
    this.start();
  }

  close() {
    if (!this.isOpen) return;
    this.turn += 1;
    this.stopRecording(true);
    this.stopStream();
    this.clearMade();
    this.root.close();
    this.onState('closed');
    if (this.opener && this.opener.isConnected) this.opener.focus();
  }

  switchMode(mode) {
    if (this.recorder) return;
    this.mode = mode;
    this.start();
  }

  async start() {
    const turn = ++this.turn;
    this.stopStream();
    this.clearMade();
    this.show('live');
    this.setStatus(this.mode === 'voice' ? 'Starting the microphone…' : 'Starting the camera…');
    this.shootBtn.disabled = true;
    const mode = this.mode;
    if (mode !== 'photo' && recordingType(mode) === null) {
      this.setStatus('This browser cannot record here. A photo still works.');
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(mode === 'voice'
        ? { audio: true }
        : {
          video: { facingMode: { ideal: this.facing }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: mode === 'video',
        });
    } catch (error) {
      if (turn === this.turn) {
        this.setStatus(refusal(error, mode));
        this.onState('refused');
      }
      return;
    }
    if (turn !== this.turn) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;
    for (const track of stream.getTracks()) {
      track.onended = () => {
        if (this.stream !== stream) return;
        this.stopRecording(false);
        this.stopStream();
        this.setStatus(`The ${mode === 'voice' ? 'microphone' : 'camera'} was turned off. Choose ${mode === 'photo' ? 'Photo' : (mode === 'video' ? 'Video' : 'Voice')} to start it again.`);
        this.shootBtn.disabled = true;
      };
    }
    if (mode !== 'voice') {
      this.preview.srcObject = stream;
      const settings = stream.getVideoTracks()[0]?.getSettings() || {};
      this.preview.classList.toggle('capture-mirrored', settings.facingMode === 'user');
      // Not awaited: a camera that never sends a picture would hold the shutter forever.
      this.preview.play().catch(() => {});
      this.showFlip();
    }
    this.setStatus(mode === 'voice' ? 'Ready to record' : '');
    this.shootBtn.disabled = false;
    this.shootBtn.focus();
    this.onState('live');
  }

  async showFlip() {
    let cameras = 0;
    try {
      cameras = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').length;
    } catch {}
    this.canFlip = cameras > 1;
    this.flipBtn.hidden = !this.canFlip || this.mode === 'voice' || !this.preview.srcObject;
  }

  shoot() {
    if (!this.stream) return;
    if (this.mode === 'photo') {
      this.takePhoto();
      return;
    }
    if (this.recorder) this.stopRecording(false);
    else this.startRecording();
  }

  takePhoto() {
    const video = this.preview;
    if (!video.videoWidth || !video.videoHeight) {
      this.setStatus('No picture from the camera yet.');
      return;
    }
    // A browser that hands the page a blank picture would make a blank photo (Stage 46).
    if (!canvasReadsBack()) {
      this.setStatus('This browser gives web pages a blank picture for what they draw, so no photo can be taken here. A video or a voice note can.');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    const turn = this.turn;
    canvas.toBlob((blob) => {
      canvas.width = 0;
      if (!blob || turn !== this.turn) return;
      this.review(new File([blob], `photo-${++this.counts.photo}.jpg`, { type: 'image/jpeg' }));
    }, 'image/jpeg', PHOTO_QUALITY);
  }

  startRecording() {
    const mode = this.mode;
    const type = recordingType(mode);
    let recorder;
    try {
      recorder = new MediaRecorder(this.stream, type ? { mimeType: type } : undefined);
    } catch {
      this.setStatus('This browser cannot record here.');
      return;
    }
    const chunks = [];
    const turn = this.turn;
    const began = performance.now();
    recorder.ondataavailable = (event) => { if (event.data && event.data.size) chunks.push(event.data); };
    recorder.onstop = () => {
      clearInterval(this.timer);
      if (this.recorder === recorder) this.recorder = null;
      this.setModesLocked(false);
      this.shootBtn.textContent = SHOOT_LABELS[mode];
      if (recorder.discarded || turn !== this.turn || !chunks.length) return;
      const kind = (recorder.mimeType || type || chunks[0].type || '').split(';')[0] || (mode === 'voice' ? 'audio/webm' : 'video/webm');
      const name = `${mode}-${++this.counts[mode]}.${fileEnding(kind, mode)}`;
      this.review(new File(chunks, name, { type: kind }));
    };
    recorder.start(1000);
    this.recorder = recorder;
    this.setModesLocked(true);
    this.shootBtn.textContent = 'Stop';
    this.root.classList.add('capture-recording');
    const tick = () => this.setStatus(`Recording ${elapsed(performance.now() - began)}`);
    tick();
    this.timer = setInterval(tick, 500);
    this.onState('recording');
  }

  stopRecording(discard) {
    const recorder = this.recorder;
    this.root.classList.remove('capture-recording');
    if (!recorder) return;
    recorder.discarded = discard;
    if (recorder.state !== 'inactive') {
      try { recorder.stop(); } catch {}
    }
  }

  review(file) {
    this.clearMade();
    this.made = file;
    this.url = URL.createObjectURL(file);
    const view = this.mode === 'photo' ? this.still : (this.mode === 'video' ? this.clip : this.sound);
    view.src = this.url;
    this.show('review');
    this.setStatus(`${file.name}, kept in this page only`);
    this.useBtn.focus();
    this.onState('review');
  }

  use() {
    const file = this.made;
    if (!file) return;
    this.made = null;
    this.onFile(file);
    this.clearMade();
    this.show('live');
    this.setStatus(`${file.name} is in the send list. Make another, or close.`);
    this.shootBtn.disabled = !this.stream;
    this.shootBtn.focus();
    this.onState('used');
  }

  again() {
    this.clearMade();
    if (!this.stream) {
      this.start();
      return;
    }
    this.show('live');
    this.setStatus('');
    this.shootBtn.focus();
  }

  // Live: the camera and the shutter. Review: what was made, and whether to send it.
  show(step) {
    const live = step === 'live';
    this.preview.hidden = !live || this.mode === 'voice';
    this.still.hidden = live || this.mode !== 'photo';
    this.clip.hidden = live || this.mode !== 'video';
    this.sound.hidden = live || this.mode !== 'voice';
    this.shootBtn.hidden = !live;
    this.shootBtn.textContent = SHOOT_LABELS[this.mode];
    this.flipBtn.hidden = !live || !this.canFlip || this.mode === 'voice';
    this.againBtn.hidden = live;
    this.useBtn.hidden = live;
    this.setModesLocked(!live);
  }

  setModesLocked(locked) {
    for (const input of this.modes) input.disabled = locked;
  }

  setStatus(text) {
    this.status.textContent = text;
  }

  clearMade() {
    this.made = null;
    for (const view of [this.still, this.clip, this.sound]) {
      if (view.getAttribute('src')) {
        if (typeof view.pause === 'function') view.pause();
        view.removeAttribute('src');
        if (typeof view.load === 'function') view.load();
      }
    }
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = '';
  }

  stopStream() {
    clearInterval(this.timer);
    const stream = this.stream;
    this.stream = null;
    this.preview.srcObject = null;
    this.flipBtn.hidden = true;
    if (stream) stream.getTracks().forEach((track) => track.stop());
  }
}
