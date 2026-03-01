// offscreen.js (MV3 offscreen document)
// Receives: { type:"PLAY_AUDIO", payload:<commentary_audio> }
// Controls: STOP_AUDIO, CLEAR_QUEUE, MUTE, UNMUTE, SET_VOLUME
// Optional status: GET_AUDIO_STATUS

let queue = [];
let isPlaying = false;
let muted = false;
let volume = 1.0;

const audio = new Audio();
audio.preload = "auto";

function applyAudioSettings() {
  audio.muted = !!muted;
  audio.volume = Math.max(0, Math.min(1, Number(volume) || 0));
}

applyAudioSettings();

function nextTrack() {
  if (!queue.length) {
    isPlaying = false;
    return;
  }

  const item = queue.shift();
  const url = item?.audio_url;
  if (!url) {
    // Skip bad item
    nextTrack();
    return;
  }

  isPlaying = true;
  audio.src = url;

  const p = audio.play();
  if (p && typeof p.catch === "function") {
    p.catch((e) => {
      console.warn("[offscreen] audio.play() failed:", e);
      // Drop this track and continue
      nextTrack();
    });
  }
}

audio.addEventListener("ended", () => {
  nextTrack();
});

audio.addEventListener("error", (e) => {
  console.warn("[offscreen] audio error:", e);
  nextTrack();
});

function stopAudio() {
  try {
    audio.pause();
    audio.currentTime = 0;
  } catch {}
  isPlaying = false;
}

function clearQueue() {
  queue = [];
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object" || !msg.type) return false;

  try {
    switch (msg.type) {
      case "PLAY_AUDIO": {
        const payload = msg.payload || {};
        queue.push(payload);

        if (!isPlaying) nextTrack();

        sendResponse({ ok: true, queued: queue.length, playing: isPlaying });
        return true;
      }

      case "STOP_AUDIO":
        stopAudio();
        sendResponse({ ok: true });
        return true;

      case "CLEAR_QUEUE":
        clearQueue();
        sendResponse({ ok: true });
        return true;

      case "MUTE":
        muted = true;
        applyAudioSettings();
        sendResponse({ ok: true, muted });
        return true;

      case "UNMUTE":
        muted = false;
        applyAudioSettings();
        sendResponse({ ok: true, muted });
        return true;

      case "SET_VOLUME":
        volume = Math.max(0, Math.min(1, Number(msg.volume)));
        applyAudioSettings();
        sendResponse({ ok: true, volume });
        return true;

      case "GET_AUDIO_STATUS":
        sendResponse({
          ok: true,
          playing: isPlaying,
          queueLength: queue.length,
          muted,
          volume
        });
        return true;

      default:
        return false;
    }
  } catch (e) {
    sendResponse({ ok: false, error: e?.message || String(e) });
    return true;
  }
});