// Stage 49: takes the sound of one track, 20 ms at a time, for the relay (client/live-relay.js).
// It runs on the browser's audio thread, so a busy page loses none of it.

const BLOCK_FRAMES = 960; // 20 ms at 48 kHz

class Ear extends AudioWorkletProcessor {
  constructor({ channelCount }) {
    super();
    this.channels = channelCount;
    // How far each sample taken moves along what comes in: 1 when it comes at 48 kHz.
    this.step = sampleRate / 48000;
    this.at = 0;
    this.last = new Float32Array(channelCount);
    this.filled = 0;
    this.block = new Float32Array(BLOCK_FRAMES * channelCount);
    this.on = true;
    this.port.onmessage = () => { this.on = false; };
  }

  process([input]) {
    if (!this.on) return false;
    // A track that is off or has ended brings nothing: that is silence, and time goes on.
    const frames = input.length ? input[0].length : 128;
    while (this.at <= frames - 1) {
      const i = Math.floor(this.at);
      const part = this.at - i;
      for (let c = 0; c < this.channels; c += 1) {
        const from = input[c];
        if (!from) continue;
        const a = i < 0 ? this.last[c] : from[i];
        this.block[c * BLOCK_FRAMES + this.filled] = part ? a + (from[i + 1] - a) * part : a;
      }
      this.at += this.step;
      this.filled += 1;
      if (this.filled === BLOCK_FRAMES) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(BLOCK_FRAMES * this.channels);
        this.filled = 0;
      }
    }
    this.at -= frames;
    for (let c = 0; c < this.channels; c += 1) this.last[c] = input[c] ? input[c][frames - 1] : 0;
    return true;
  }
}

registerProcessor('ephera-ear', Ear);
