/**
 * EPHERA — Sound in packets of one size, from Firefox (Stage 49)
 *
 * A packet of sound is larger or smaller with the words in it, and somebody who only sees sealed
 * packets go by can tell something from that. The other browsers send packets of one size when a
 * description asks for them (evenSound in transport.js). Firefox does not, but it lets a worker
 * have each packet before it is sealed. Here they are filled up the way Opus itself provides for
 * (RFC 6716, 3.2.5), so every browser plays them as they are.
 */

// Opus keeps to at most twice its average, which is 80 bytes in one channel, or 160 in two.
const STEP = 160;

// The packet with nothing added but room, `size` bytes in all: at least two more than it has.
export function filled(packet, size) {
  const kind = packet[0] & 3;
  const frames = kind === 3 ? packet[1] : [0x01, 0x02, 0x82][kind];
  const sound = packet.subarray(kind === 3 ? 2 : 1);
  const out = new Uint8Array(size);
  out[0] = packet[0] | 3;
  out[1] = frames | 0x40;
  // How much room follows the sound: 255 stands for 254, and more in the next byte.
  let at = 2;
  let room = size - 3 - sound.length;
  for (; room > 254; room -= 255) {
    out[at] = 255;
    at += 1;
  }
  out[at] = room;
  out.set(sound, at + 1);
  return out;
}

self.onrtctransform = ({ transformer }) => {
  // Of the largest packet so far, so that it settles at once and stays.
  let size = STEP;
  transformer.readable.pipeThrough(new TransformStream({
    transform(frame, out) {
      const packet = new Uint8Array(frame.data);
      while (size < packet.length + 2) size += STEP;
      frame.data = filled(packet, size).buffer;
      out.enqueue(frame);
    },
  })).pipeTo(transformer.writable).catch(() => {});
};

self.postMessage('ready');
