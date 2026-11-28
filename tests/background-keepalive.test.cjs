const test = require('node:test');
const assert = require('node:assert/strict');
const { create, SILENT_GAIN, TONE_HZ } = require('../background-keepalive.js');

function fakes({ captureStream = true, playRejects = false } = {}) {
  const log = [];
  const listeners = {};
  const tracks = [];
  const video = {
    paused: true, muted: false, volume: 1, srcObject: null,
    play() { log.push(`play muted=${this.muted}`); if (playRejects && !this.muted) return Promise.reject(new Error('NotAllowed')); this.paused = false; return Promise.resolve(); },
    pause() { log.push('pause'); this.paused = true; },
    addEventListener(name, fn) { listeners[name] = fn; },
    requestPictureInPicture() { log.push('pip'); listeners.enterpictureinpicture(); return Promise.resolve(); },
  };
  const canvas = {
    getContext: () => ({}),
    captureStream: captureStream ? (fps) => { log.push(`capture ${fps}`); return { addTrack: (t) => tracks.push(t), kind: 'canvas' }; } : undefined,
  };
  let gainValue = null;
  class AudioContext {
    constructor() { this.state = 'suspended'; log.push('ctx'); }
    resume() { this.state = 'running'; log.push('resume'); return Promise.resolve(); }
    createOscillator() { return { frequency: { set value(v) { log.push(`hz ${v}`); } }, connect() {}, start() { log.push('osc'); } }; }
    createGain() { return { gain: { set value(v) { gainValue = v; } }, connect() {} }; }
    createMediaStreamDestination() { return { stream: { kind: 'audio', getAudioTracks: () => ['audioTrack'] } }; }
  }
  const doc = { pictureInPictureEnabled: true, pictureInPictureElement: null };
  return { video, canvas, win: { AudioContext }, doc, log, tracks, listeners, gain: () => gainValue };
}
const flush = () => new Promise((r) => setImmediate(r));

test('arming builds a canvas video with a near-silent audio track and plays it unmuted from the tap', async () => {
  const f = fakes();
  let draws = 0;
  const ka = create({ video: f.video, canvas: f.canvas, draw: () => draws++, win: f.win, doc: f.doc });
  assert.equal(ka.armed, false);
  assert.equal(ka.arm(), true);
  assert.equal(f.video.srcObject.kind, 'canvas');
  assert.deepEqual(f.tracks, ['audioTrack']);
  assert.equal(f.gain(), SILENT_GAIN);
  assert(draws >= 1, 'canvas has content before capture');
  assert(f.log.includes('play muted=false'));
  assert.equal(f.video.volume, 1);
  assert(f.log.includes(`hz ${TONE_HZ}`), 'low inaudible tone');
  // Above Chrome's ~-72 dBFS "playing sound" threshold, far below hearing at 20 Hz.
  const dbfs = 20 * Math.log10(SILENT_GAIN * f.video.volume);
  assert(dbfs > -72 && dbfs <= -55, `level ${dbfs} dBFS`);
  await flush();
  assert.equal(f.video.paused, true, 'paused again because nothing needs it yet');
});

test('runs only while active, and keeps running in the floating window', async () => {
  const f = fakes();
  const ka = create({ video: f.video, canvas: f.canvas, draw() {}, win: f.win, doc: f.doc });
  ka.setActive(true); // before arming: nothing to play yet
  assert.equal(ka.active, false);
  ka.arm(); await flush();
  assert.equal(ka.active, true);
  assert.equal(f.video.paused, false, 'stays playing when needed right after arming');
  await ka.requestPip();
  assert.equal(ka.inPip, true);
  ka.setActive(false);
  assert.equal(f.video.paused, false, 'still drives the floating window');
  f.listeners.leavepictureinpicture();
  assert.equal(ka.active, false);
  assert.equal(f.video.paused, false, 'grace period: not paused straight away');
  await new Promise((r) => setTimeout(r, 2600));
  assert.equal(f.video.paused, true, 'stops once the window closes and it is not needed');
});

test('bridges quick stop/start gaps (e.g. between songs) without pausing', async () => {
  const f = fakes();
  const ka = create({ video: f.video, canvas: f.canvas, draw() {}, win: f.win, doc: f.doc, graceMs: 40 });
  ka.arm(); ka.setActive(true); await flush();
  f.log.length = 0;
  ka.setActive(false);        // song ended / still connecting…
  await new Promise((r) => setTimeout(r, 10));
  ka.setActive(true);         // …next song starts
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(f.video.paused, false, 'never paused across the gap');
  assert(!f.log.some((l) => l.startsWith('play')), 'no new play() needed (none would be allowed with the screen off)');
  ka.setActive(false, { immediate: true }); // the user pressed pause
  assert.equal(f.video.paused, true);
});

test('a later tap unmutes a keep-alive that was only allowed to start muted', async () => {
  const f = fakes({ playRejects: true });
  const events = [];
  const ka = create({ video: f.video, canvas: f.canvas, draw() {}, win: f.win, doc: f.doc, onEvent: (name) => events.push(name) });
  ka.arm(); ka.setActive(true); await flush();
  assert.equal(ka.audible, false);
  assert(events.includes('play-blocked') && events.includes('muted-start'), 'reported for the background log');
  ka.arm(); // next tap
  assert.equal(ka.audible, true);
  assert(events.includes('unmuted'));
  ka.setActive(false, { immediate: true }); // stop the redraw timer
});

test('falls back to muted playback, and to an audio-only stream without canvas capture', async () => {
  const f = fakes({ playRejects: true, captureStream: false });
  const ka = create({ video: f.video, canvas: f.canvas, draw() {}, win: f.win, doc: f.doc });
  ka.arm();
  assert.equal(f.video.srcObject.kind, 'audio');
  await flush();
  assert(f.log.includes('play muted=true'));
});

test('requestPip rejects before arming or when unsupported', async () => {
  const f = fakes();
  f.doc.pictureInPictureEnabled = false;
  const ka = create({ video: f.video, canvas: f.canvas, draw() {}, win: f.win, doc: f.doc });
  await assert.rejects(ka.requestPip(), /Not armed/);
  ka.arm();
  await assert.rejects(ka.requestPip(), /not supported/);
});
