// Keeps the page "playing media" so phones don't pause the embedded YouTube
// player when the app is hidden or the screen is off.
//
// How it works (the same technique as the Y2K pocket player):
//   1. A <canvas> is turned into a live video with canvas.captureStream().
//   2. An inaudible 20 Hz tone (about -60 dBFS) is added as an audio track via
//      a Web Audio MediaStreamDestination.
//   3. That stream plays UNMUTED in a real <video> element, started from a
//      tap. To the browser the page is now actively playing audible media, so
//      it keeps running (and the hidden YouTube iframe keeps playing).
//   4. The same video can pop out into a floating Picture-in-Picture window
//      that shows the Now Playing card, which also keeps the page alive.
//
// The keep-alive only runs while it's needed (YouTube video mode + playing),
// so it never competes with songs that already play through native <audio>.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.BackgroundKeepAlive = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  // The keep-alive tone: 20 Hz at about -60 dBFS. Browsers (Chrome's
  // "is this tab playing sound?" check ignores anything below ~-72 dBFS)
  // count this as real sound, so the app keeps background priority even
  // between songs. People can't hear it: at 20 Hz hearing needs ~75+ dB SPL,
  // and -60 dBFS on headphones at full volume is around 40 dB SPL.
  const SILENT_GAIN = 0.001;
  const TONE_HZ = 20;
  const VIDEO_VOLUME = 1;

  // graceMs: how long the keep-alive keeps running after it stops being
  // needed. A quick stop/start (e.g. between songs) must never go silent,
  // or a phone with the screen off freezes the page for good.
  // onEvent(name, detail): optional diagnostics hook ("play-blocked", "muted-start", ...).
  function create({ video, canvas, draw, fps = 15, win = globalThis, doc = globalThis.document, onPipChange, onEvent, graceMs = 2500 } = {}) {
    let armed = false;
    let wanted = false;
    let inPip = false;
    let audioCtx = null;
    let timer = null;
    let offTimer = null;

    const emit = (name, detail) => {
      try { if (typeof onEvent === "function") onEvent(name, detail); } catch (error) {}
    };

    function render() {
      try { draw(canvas.getContext("2d"), { inPip }); } catch (error) {}
    }

    function buildStream() {
      let stream = null;
      if (canvas && typeof canvas.captureStream === "function") {
        render(); // A canvas must have content before capture on some browsers.
        stream = canvas.captureStream(fps);
      }
      const AudioCtx = win.AudioContext || win.webkitAudioContext;
      if (AudioCtx) {
        audioCtx = new AudioCtx();
        const osc = audioCtx.createOscillator();
        try { osc.frequency.value = TONE_HZ; } catch (error) {}
        const gain = audioCtx.createGain();
        gain.gain.value = SILENT_GAIN;
        const dest = audioCtx.createMediaStreamDestination();
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        const audioTrack = dest.stream.getAudioTracks()[0];
        if (stream && audioTrack) stream.addTrack(audioTrack);
        else if (!stream) stream = dest.stream; // No canvas capture: audio-only keep-alive.
      }
      return stream;
    }

    function resumeAudio() {
      if (audioCtx && audioCtx.state === "suspended") {
        try {
          const result = audioCtx.resume();
          if (result && typeof result.catch === "function") result.catch(() => {});
        } catch (error) {}
      }
    }

    function playVideo() {
      video.muted = false;
      video.volume = VIDEO_VOLUME;
      let attempt;
      try { attempt = Promise.resolve(video.play()); } catch (error) { attempt = Promise.reject(error); }
      // If audible playback is refused, a muted video still allows the
      // floating window (but can't keep audio alive by itself).
      return attempt.catch((error) => {
        emit("play-blocked", error && error.name);
        video.muted = true;
        return Promise.resolve(video.play()).then(() => emit("muted-start"));
      });
    }

    const shouldRun = () => wanted || inPip;

    function startLoop() {
      if (!timer) timer = setInterval(render, 1000);
    }

    function stopLoop() {
      clearInterval(timer);
      timer = null;
    }

    // Call synchronously inside a tap/click so the browser allows audible playback.
    function arm() {
      if (armed) {
        resumeAudio();
        if (shouldRun() && video.paused) playVideo().catch(() => {});
        // An earlier start may have only been allowed muted; a tap can unmute.
        else if (!video.paused && video.muted) { video.muted = false; video.volume = VIDEO_VOLUME; emit("unmuted"); }
        return true;
      }
      let stream;
      try { stream = buildStream(); } catch (error) { return false; }
      if (!stream) return false;
      video.srcObject = stream;
      armed = true;
      resumeAudio();
      // Play once from the tap (this unlocks later programmatic starts),
      // then pause again unless it's needed right now.
      playVideo().then(() => { if (!shouldRun()) video.pause(); }, () => {});
      return true;
    }

    function stopNow() {
      clearTimeout(offTimer);
      offTimer = null;
      if (shouldRun()) return;
      if (!video.paused) video.pause();
      stopLoop();
    }

    // setActive(false) waits graceMs before pausing unless { immediate: true }.
    function setActive(on, { immediate = false } = {}) {
      wanted = !!on;
      if (!armed) return;
      if (shouldRun()) {
        clearTimeout(offTimer);
        offTimer = null;
        resumeAudio();
        render();
        if (video.paused) playVideo().catch(() => {});
        startLoop();
      } else if (immediate || !graceMs) {
        stopNow();
      } else if (!offTimer && !video.paused) {
        offTimer = setTimeout(stopNow, graceMs);
      }
    }

    function requestPip() {
      if (!armed) return Promise.reject(new Error("Not armed"));
      try {
        if (typeof video.requestPictureInPicture === "function" && doc && doc.pictureInPictureEnabled) {
          if (doc.pictureInPictureElement === video) return Promise.resolve();
          return video.requestPictureInPicture();
        }
        if (typeof video.webkitSetPresentationMode === "function" &&
            (!video.webkitSupportsPresentationMode || video.webkitSupportsPresentationMode("picture-in-picture"))) {
          video.webkitSetPresentationMode("picture-in-picture");
          return Promise.resolve();
        }
      } catch (error) {
        return Promise.reject(error);
      }
      return Promise.reject(new Error("Picture-in-Picture is not supported"));
    }

    function exitPip() {
      try {
        if (doc && doc.pictureInPictureElement === video) return doc.exitPictureInPicture();
        if (video.webkitPresentationMode === "picture-in-picture") video.webkitSetPresentationMode("inline");
      } catch (error) {}
      return Promise.resolve();
    }

    function setPip(value) {
      if (inPip === value) return;
      inPip = value;
      render();
      if (inPip) startLoop();
      else if (!wanted) setActive(false);
      if (typeof onPipChange === "function") onPipChange(inPip);
    }

    if (video && typeof video.addEventListener === "function") {
      video.addEventListener("enterpictureinpicture", () => setPip(true));
      video.addEventListener("leavepictureinpicture", () => setPip(false));
      video.addEventListener("webkitpresentationmodechanged", () => setPip(video.webkitPresentationMode === "picture-in-picture"));
    }

    return {
      arm,
      setActive,
      requestPip,
      exitPip,
      render,
      get armed() { return armed; },
      // False if browsers only allowed a muted start (which can't keep audio alive).
      get audible() { return armed && !video.muted; },
      get active() { return armed && shouldRun(); },
      get inPip() { return inPip; },
    };
  }

  return { create, SILENT_GAIN, TONE_HZ };
});
