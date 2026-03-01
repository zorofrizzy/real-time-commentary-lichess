// popup.js
const els = {
  baseWsUrl: document.getElementById("baseWsUrl"),
  saveBaseUrl: document.getElementById("saveBaseUrl"),

  detectedSummary: document.getElementById("detectedSummary"),
  playersSummary: document.getElementById("playersSummary"),
  wsBadge: document.getElementById("wsBadge"),
  wsGame: document.getElementById("wsGame"),
  errorLine: document.getElementById("errorLine"),

  connect: document.getElementById("connect"),
  disconnect: document.getElementById("disconnect"),
  refresh: document.getElementById("refresh"),

  queueSummary: document.getElementById("queueSummary"),
  continueQueue: document.getElementById("continueQueue"),
  discardQueue: document.getElementById("discardQueue"),

  // Audio controls (type-based)
  muteBtn: document.getElementById("muteBtn"),
  unmuteBtn: document.getElementById("unmuteBtn"),
  stopAudioBtn: document.getElementById("stopAudioBtn"),
  clearAudioQueueBtn: document.getElementById("clearAudioQueueBtn"),
  volumeSlider: document.getElementById("volumeSlider"),
  volumeLabel: document.getElementById("volumeLabel"),

  lastJson: document.getElementById("lastJson"),
  copyLast: document.getElementById("copyLast")
};

let selectedOldGameId = null;
let lastJsonText = "";

function pretty(obj) {
  try {
    return JSON.stringify(obj, null, 2);
  } catch (e) {
    return JSON.stringify({ error: "unserializable", message: String(e) }, null, 2);
  }
}

function setError(msg) {
  els.errorLine.textContent = msg ? `Error: ${msg}` : "";
}

async function bg(action, extra = {}) {
  return await chrome.runtime.sendMessage({ action, ...extra });
}

// Audio control messages must be type-based to avoid action collisions
async function audio(msg) {
  return await chrome.runtime.sendMessage(msg);
}

function summarizeDetected(detectedGame, currentGameId) {
  if (!detectedGame && !currentGameId) return "Not detected (open a Lichess game or TV page).";
  const gid = detectedGame?.game_id || currentGameId || "—";
  const type = detectedGame?.game_type ? ` — ${detectedGame.game_type}` : "";
  return `${gid}${type}`;
}

function summarizePlayers(detectedGame) {
  const w = detectedGame?.white?.name ? `${detectedGame.white.name}${detectedGame.white.rating ? ` (${detectedGame.white.rating})` : ""}` : "—";
  const b = detectedGame?.black?.name ? `${detectedGame.black.name}${detectedGame.black.rating ? ` (${detectedGame.black.rating})` : ""}` : "—";
  return `White: ${w} | Black: ${b}`;
}

function renderQueueSummary(queueSummary) {
  selectedOldGameId = null;

  if (!queueSummary || !queueSummary.length) {
    els.queueSummary.textContent = "None";
    els.continueQueue.disabled = true;
    els.discardQueue.disabled = true;
    return;
  }

  // Choose the largest queue as the default selection
  const top = queueSummary[0];
  selectedOldGameId = top.game_id;

  const parts = queueSummary.slice(0, 3).map((q) => {
    const last = q.last_san ? `last: ${q.last_san}` : "last: —";
    return `${q.game_id} (${q.count}) ${last}`;
  });

  els.queueSummary.textContent = parts.join(" | ") + (queueSummary.length > 3 ? ` | +${queueSummary.length - 3} more` : "");
  els.continueQueue.disabled = !selectedOldGameId;
  els.discardQueue.disabled = !selectedOldGameId;
}

function renderLastJson(evt) {
  if (!evt) {
    lastJsonText = "—";
    els.lastJson.textContent = "—";
    return;
  }
  lastJsonText = pretty(evt);
  els.lastJson.textContent = lastJsonText;
}

function renderWs(ws) {
  const status = ws?.status || "disconnected";
  els.wsBadge.textContent = status;
  els.wsGame.textContent = ws?.gameId || "—";

  // Button states
  els.connect.disabled = status === "connected" || status === "connecting";
  els.disconnect.disabled = status === "disconnected";
}

async function refreshStatus() {
  setError("");
  const st = await bg("GET_STATUS");

  if (!st?.ok) {
    setError(st?.error || "Unknown error");
    els.detectedSummary.textContent = "—";
    els.playersSummary.textContent = "—";
    renderWs({ status: "disconnected", gameId: null });
    renderQueueSummary([]);
    renderLastJson(null);
    return;
  }

  els.baseWsUrl.value = st.baseWsUrl || "ws://localhost:8000";

  if (!st.onLichess) {
    els.detectedSummary.textContent = "Not on lichess.org";
    els.playersSummary.textContent = "—";
    if (st.detectError) setError(st.detectError);
  } else if (st.detectError) {
    els.detectedSummary.textContent = "Lichess page open, but content script unavailable.";
    els.playersSummary.textContent = "—";
    setError(st.detectError);
  } else {
    els.detectedSummary.textContent = summarizeDetected(st.detectedGame, st.currentGameId);
    els.playersSummary.textContent = summarizePlayers(st.detectedGame);
  }

  renderWs(st.ws);
  renderQueueSummary(st.queueSummary);
  renderLastJson(st.lastCommentaryEvent);
}

async function copyText(txt) {
  try {
    await navigator.clipboard.writeText(txt);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = txt;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

els.saveBaseUrl.addEventListener("click", async () => {
  const url = (els.baseWsUrl.value || "").trim();
  if (!url) return setError("Base WS URL cannot be empty.");
  const res = await bg("SET_BASE_WS_URL", { baseWsUrl: url });
  if (!res?.ok) setError(res?.error || "Failed to save base WS URL.");
  await refreshStatus();
});

els.connect.addEventListener("click", async () => {
  setError("");
  const res = await bg("CONNECT_CURRENT_TAB");
  if (!res?.ok) setError(res?.error || "Failed to connect.");
  await refreshStatus();
});

els.disconnect.addEventListener("click", async () => {
  setError("");
  const res = await bg("DISCONNECT");
  if (!res?.ok) setError(res?.error || "Failed to disconnect.");
  await refreshStatus();
});

els.refresh.addEventListener("click", async () => {
  await refreshStatus();
});

els.continueQueue.addEventListener("click", async () => {
  setError("");
  if (!selectedOldGameId) return;
  const res = await bg("CONTINUE_QUEUE", { gameId: selectedOldGameId });
  if (!res?.ok) setError(res?.error || "Failed to continue queue.");
  await refreshStatus();
});

els.discardQueue.addEventListener("click", async () => {
  setError("");
  if (!selectedOldGameId) return;
  const res = await bg("CLEAR_QUEUE", { gameId: selectedOldGameId }); // move queue clear (action-based)
  if (!res?.ok) setError(res?.error || "Failed to clear queue.");
  await refreshStatus();
});

els.copyLast.addEventListener("click", async () => {
  await copyText(lastJsonText || els.lastJson.textContent || "");
});

// ---- AUDIO CONTROLS (type-based) ----
els.muteBtn.addEventListener("click", async () => {
  try { await audio({ type: "MUTE" }); } catch {}
});

els.unmuteBtn.addEventListener("click", async () => {
  try { await audio({ type: "UNMUTE" }); } catch {}
});

els.stopAudioBtn.addEventListener("click", async () => {
  try { await audio({ type: "STOP_AUDIO" }); } catch {}
});

els.clearAudioQueueBtn.addEventListener("click", async () => {
  // audio queue clear (type-based) — does NOT collide with action:"CLEAR_QUEUE"
  try { await audio({ type: "CLEAR_QUEUE" }); } catch {}
});

els.volumeSlider.addEventListener("input", async (e) => {
  const value = Number(e.target.value || 0);
  els.volumeLabel.textContent = `${value}%`;
  const normalized = Math.max(0, Math.min(100, value)) / 100;
  try { await audio({ type: "SET_VOLUME", volume: normalized }); } catch {}
});

// Initial load + light refresh while popup is open
refreshStatus();
const timer = setInterval(refreshStatus, 1000);
window.addEventListener("unload", () => clearInterval(timer));