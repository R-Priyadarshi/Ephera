// Stage 49: the beat of live media through the relay (client/live-relay.js). A browser slows
// the timers of a page in the background to one a second, and a device that shows its screen
// is usually looking at another page; the timers of a worker keep their pace.

onmessage = (event) => {
  setInterval(() => postMessage(Date.now()), event.data);
};
