// background.js (MV3 service worker)
// - Tracks per-tab current game
// - Maintains WS connection to backend for current game
// - Queues "old game" moves arriving during/after GAME_SWITCH until user Continue/Discard
// - Stores latest commentary_audio event in chrome.storage.session
// - Forwards commentary_audio to offscreen audio player (MV3)

const DEFAULT_BASE_WS_URL = "ws://localhost:8000";
const PING_INTERVAL_MS = 15000;
const MAX_EVENTS_PER_GAME = 20;

const state = {
  // base websocket URL configurable via storage
  baseWsUrl: DEFAULT_BASE_WS_URL,

  // per tab state:
  // tabs[tabId] = {
  //   currentGameId: string|null,
  //   lastDetected: {game_id, game_type, white, black, moves, snap, lastPly} | null,
  //   ws: { gameId, socket, status, pingTimer } | null,
  //   pendingQueues: { [gameId]: Array<MovePayload> },
  //   outbox: { [gameId]: Array<MovePayload> } // unsent because ws disconnected
  // }
  tabs: {},

  // commentary events per game in memory: gameEvents[gameId] = Array<CommentaryEvent>
  gameEvents: {}
};

// --- Offscreen audio helpers (MV3) ---
async function ensureOffscreenAudio() {
  // If already created, no-op.
  try {
    if (chrome.offscreen?.hasDocument) {
      const has = await chrome.offscreen.hasDocument();
      if (has) return;
    }
  } catch {
    // ignore and try create below
  }

  try {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["AUDIO_PLAYBACK"],
      justification: "Play commentary audio reliably in MV3 even when popup closes."
    });
  } catch (e) {
    // If it already exists, Chrome may throw; treat as ok.
    // Still log for diagnostics.
    console.warn("[bg] ensureOffscreenAudio createDocument error:", e);
  }
}

async function sendToOffscreen(msg) {
  await ensureOffscreenAudio();
  try {
    // Mark as background-originated to avoid the background re-processing its own sendMessage.
    return await chrome.runtime.sendMessage({ ...msg, __from_bg: true });
  } catch (e) {
    console.warn("[bg] Failed to send message to offscreen:", e);
    return { ok: false, error: e?.message || String(e) };
  }
}

function forwardCommentaryAudioToOffscreen(data) {
  // Fire and forget; do not block WS message handler.
  sendToOffscreen({ type: "PLAY_AUDIO", payload: data }).catch(() => {});
}

// --- URL resolution for audio_url (backend may send relative path like "/audio/x.mp3") ---
function httpBaseFromWsBase(wsBase) {
  // ws://host:port[/...] -> http://host:port
  // wss://host:port[/...] -> https://host:port
  try {
    const raw = (wsBase || DEFAULT_BASE_WS_URL).trim();
    const u = new URL(raw);
    const proto = u.protocol === "wss:" ? "https:" : "http:";
    return `${proto}//${u.host}`;
  } catch {
    // fallback: assume localhost default
    return "http://localhost:8000";
  }
}

function resolveAudioUrl(audioUrl) {
  if (!audioUrl || typeof audioUrl !== "string") return audioUrl;
  // Absolute already
  if (/^https?:\/\//i.test(audioUrl)) return audioUrl;

  const baseHttp = httpBaseFromWsBase(state.baseWsUrl || DEFAULT_BASE_WS_URL);

  // Relative like /audio/x.mp3
  if (audioUrl.startsWith("/")) return `${baseHttp}${audioUrl}`;

  // Other relative forms: "audio/x.mp3"
  return `${baseHttp}/${audioUrl.replace(/^\/+/, "")}`;
}

function ensureTab(tabId) {
  if (!state.tabs[tabId]) {
    state.tabs[tabId] = {
      currentGameId: null,
      lastDetected: null,
      ws: null,
      pendingQueues: {},
      outbox: {}
    };
  }
  return state.tabs[tabId];
}

function isLikelyLichessTab(tab) {
  try {
    const url = tab?.url || "";
    return typeof url === "string" && url.startsWith("https://lichess.org/");
  } catch {
    return false;
  }
}

function normalizeIncoming(msg) {
  if (!msg || typeof msg !== "object") return { kind: "unknown" };

  // Support both:
  // 1) { event: "move", ... } and { event:"game_switch", ... }
  // 2) { type: "MOVE_EVENT", payload:{...}} and { type:"GAME_SWITCH", payload:{...}}
  // 3) { type: "MOVE_EVENT", ...payloadFields... } (defensive)
  const type = msg.type;
  const event = msg.event;

  // MV from Agent1: msg.event === "move"|"game_switch"
  if (event === "move") return { kind: "move", payload: msg };
  if (event === "game_switch") return { kind: "game_switch", payload: msg };

  // Spec variant: msg.type
  if (type === "MOVE_EVENT") {
    const p = msg.payload && typeof msg.payload === "object" ? msg.payload : msg;
    return { kind: "move", payload: p };
  }
  if (type === "GAME_SWITCH") {
    const p = msg.payload && typeof msg.payload === "object" ? msg.payload : msg;
    return { kind: "game_switch", payload: p };
  }

  return { kind: "unknown" };
}

function safeJsonStringify(obj) {
  try {
    return JSON.stringify(obj);
  } catch (e) {
    // last resort
    return JSON.stringify({ error: "unserializable", message: String(e) });
  }
}

async function loadBaseWsUrl() {
  try {
    const res = await chrome.storage.sync.get({ baseWsUrl: DEFAULT_BASE_WS_URL });
    if (res?.baseWsUrl && typeof res.baseWsUrl === "string") {
      state.baseWsUrl = res.baseWsUrl;
    }
  } catch {
    // ignore
  }
}

async function setBaseWsUrl(url) {
  state.baseWsUrl = url;
  try {
    await chrome.storage.sync.set({ baseWsUrl: url });
  } catch {
    // ignore
  }
}

function wsUrlForGame(gameId) {
  const base = (state.baseWsUrl || DEFAULT_BASE_WS_URL).replace(/\/+$/, "");
  return `${base}/ws/commentary/${encodeURIComponent(gameId)}`;
}

function closeWs(tabId) {
  const tab = ensureTab(tabId);
  const ws = tab.ws;
  if (!ws) return;

  try {
    if (ws.pingTimer) clearInterval(ws.pingTimer);
  } catch {}
  ws.pingTimer = null;

  try {
    ws.socket?.close();
  } catch {}
  tab.ws = null;
}

function pushCommentaryEvent(gameId, evt) {
  if (!gameId) return;
  if (!state.gameEvents[gameId]) state.gameEvents[gameId] = [];
  state.gameEvents[gameId].push(evt);
  if (state.gameEvents[gameId].length > MAX_EVENTS_PER_GAME) {
    state.gameEvents[gameId] = state.gameEvents[gameId].slice(-MAX_EVENTS_PER_GAME);
  }

  // Store latest in session (per-game and global latest)
  try {
    chrome.storage.session.set({
      [`lastCommentaryEvent:${gameId}`]: evt,
      lastCommentaryEvent: evt
    });
  } catch {
    // ignore
  }
}

function connectWs(tabId, gameId) {
  const tab = ensureTab(tabId);
  if (!gameId) {
    return { ok: false, error: "No game_id detected for this tab." };
  }

  // If already connected to same game, no-op
  if (tab.ws && tab.ws.gameId === gameId && tab.ws.status === "connected") {
    return { ok: true, status: "connected", gameId };
  }

  // Close any existing WS for this tab (we keep exactly one long-lived WS per tab)
  closeWs(tabId);

  const url = wsUrlForGame(gameId);
  let socket;
  try {
    socket = new WebSocket(url);
  } catch (e) {
    tab.ws = { gameId, socket: null, status: "disconnected", pingTimer: null };
    return { ok: false, error: `Failed to create WebSocket: ${e?.message || String(e)}` };
  }

  tab.ws = { gameId, socket, status: "connecting", pingTimer: null };

  socket.addEventListener("open", () => {
    // Mark connected
    const t = ensureTab(tabId);
    if (!t.ws || t.ws.socket !== socket) return; // stale
    t.ws.status = "connected";

    // Start keepalive ping
    try {
      t.ws.pingTimer = setInterval(() => {
        try {
          if (t.ws && t.ws.socket && t.ws.socket.readyState === WebSocket.OPEN) {
            t.ws.socket.send("ping");
          }
        } catch {
          // ignore
        }
      }, PING_INTERVAL_MS);
    } catch {
      // ignore
    }

    // Flush outbox for this game (unsent moves while disconnected)
    flushOutbox(tabId, gameId);
  });

  socket.addEventListener("message", (ev) => {
    const t = ensureTab(tabId);
    if (!t.ws || t.ws.socket !== socket) return; // stale
    let data = null;
    try {
      data = typeof ev.data === "string" ? JSON.parse(ev.data) : null;
    } catch {
      // ignore non-json
      return;
    }

    if (data && data.event === "commentary_audio" && data.game_id) {
      // Keep existing storage behavior
      pushCommentaryEvent(data.game_id, data);

      // NEW: ensure audio_url is playable even if backend returns relative path
      const payload = { ...data };
      if (payload.audio_url) payload.audio_url = resolveAudioUrl(payload.audio_url);

      // NEW: forward to offscreen player
      forwardCommentaryAudioToOffscreen(payload);
    }
  });

  socket.addEventListener("close", () => {
    const t = ensureTab(tabId);
    if (!t.ws || t.ws.socket !== socket) return; // stale
    try {
      if (t.ws.pingTimer) clearInterval(t.ws.pingTimer);
    } catch {}
    t.ws = { gameId, socket: null, status: "disconnected", pingTimer: null };
  });

  socket.addEventListener("error", () => {
    const t = ensureTab(tabId);
    if (!t.ws || t.ws.socket !== socket) return; // stale
    // Let close handler finalize state; mark error-ish status now
    t.ws.status = "disconnected";
  });

  return { ok: true, status: "connecting", gameId };
}

function queueOldGameMove(tabId, gameId, payload) {
  const tab = ensureTab(tabId);
  if (!tab.pendingQueues[gameId]) tab.pendingQueues[gameId] = [];
  tab.pendingQueues[gameId].push(payload);
}

function queueOutbox(tabId, gameId, payload) {
  const tab = ensureTab(tabId);
  if (!tab.outbox[gameId]) tab.outbox[gameId] = [];
  tab.outbox[gameId].push(payload);
  // keep outbox from growing without bound
  if (tab.outbox[gameId].length > 200) tab.outbox[gameId] = tab.outbox[gameId].slice(-200);
}

function sendMoveToBackend(tabId, payload) {
  const tab = ensureTab(tabId);
  const gameId = payload?.game_id || tab.currentGameId;
  if (!gameId) return { ok: false, error: "Missing game_id" };

  // Only forward to backend for the currently selected game (spec)
  if (tab.currentGameId && payload?.game_id && payload.game_id !== tab.currentGameId) {
    // It's for an old game; queue it for user decision
    queueOldGameMove(tabId, payload.game_id, payload);
    return { ok: true, queued: true, reason: "old_game" };
  }

  // Send via WS if connected for this tab/game
  const ws = tab.ws;
  if (!ws || ws.gameId !== gameId || !ws.socket || ws.socket.readyState !== WebSocket.OPEN) {
    // not connected; keep in outbox (for current game) so Connect can flush
    queueOutbox(tabId, gameId, payload);
    return { ok: true, queued: true, reason: "ws_not_connected" };
  }

  try {
    ws.socket.send(safeJsonStringify(payload));
    return { ok: true, sent: true };
  } catch (e) {
    queueOutbox(tabId, gameId, payload);
    return { ok: false, error: e?.message || String(e), queued: true };
  }
}

function flushOutbox(tabId, gameId) {
  const tab = ensureTab(tabId);
  const ws = tab.ws;
  if (!ws || ws.gameId !== gameId || !ws.socket || ws.socket.readyState !== WebSocket.OPEN) return;

  const q = tab.outbox[gameId] || [];
  if (!q.length) return;

  const toSend = q.splice(0, q.length);
  tab.outbox[gameId] = [];

  for (const payload of toSend) {
    try {
      ws.socket.send(safeJsonStringify(payload));
    } catch {
      // if sending fails mid-flush, re-queue remainder
      queueOutbox(tabId, gameId, payload);
    }
  }
}

function summarizeQueues(tabId) {
  const tab = ensureTab(tabId);
  const summary = [];
  for (const [gameId, q] of Object.entries(tab.pendingQueues || {})) {
    if (!q || !q.length) continue;
    const last = q[q.length - 1];
    summary.push({
      game_id: gameId,
      count: q.length,
      last_move_number: last?.move_number ?? null,
      last_san: last?.snap ?? null,
      last_ts: last?.ts ?? null
    });
  }
  // Sort: largest first
  summary.sort((a, b) => (b.count || 0) - (a.count || 0));
  return summary;
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs.length ? tabs[0] : null;
}

async function fetchLichessJsonFromTab(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: "GET_LICHESS_JSON" });
    // content.js returns { ok, changed, data }
    if (!res || !res.ok) return { ok: false, error: res?.error || "No response from content script." };
    return { ok: true, data: res.data };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

async function buildStatusForActiveTab() {
  const tab = await getActiveTab();
  if (!tab?.id) {
    return { ok: false, error: "No active tab." };
  }

  const tabId = tab.id;
  const tstate = ensureTab(tabId);

  const onLichess = isLikelyLichessTab(tab);
  let detected = null;
  let detectError = null;

  if (onLichess) {
    const res = await fetchLichessJsonFromTab(tabId);
    if (res.ok) {
      detected = res.data;
      tstate.lastDetected = detected;
      // if we can detect game id, keep currentGameId in sync unless already set
      if (detected?.game_id) {
        if (!tstate.currentGameId) tstate.currentGameId = detected.game_id;
      }
    } else {
      detectError = res.error;
    }
  }

  const wsStatus = tstate.ws?.status || "disconnected";
  const wsGameId = tstate.ws?.gameId || null;

  // latest commentary event: prefer current game
  const currentGameId = tstate.currentGameId || detected?.game_id || null;
  let lastEvent = null;
  if (currentGameId) {
    lastEvent = state.gameEvents[currentGameId]?.slice(-1)[0] || null;
    if (!lastEvent) {
      try {
        const sess = await chrome.storage.session.get([`lastCommentaryEvent:${currentGameId}`, "lastCommentaryEvent"]);
        lastEvent = sess[`lastCommentaryEvent:${currentGameId}`] || sess.lastCommentaryEvent || null;
      } catch {
        // ignore
      }
    }
  } else {
    try {
      const sess = await chrome.storage.session.get(["lastCommentaryEvent"]);
      lastEvent = sess.lastCommentaryEvent || null;
    } catch {
      // ignore
    }
  }

  return {
    ok: true,
    tabId,
    onLichess,
    detectError,
    baseWsUrl: state.baseWsUrl,
    detectedGame: detected
      ? {
          game_id: detected.game_id || null,
          game_type: detected.game_type || null,
          white: detected.white || null,
          black: detected.black || null
        }
      : null,
    currentGameId: tstate.currentGameId || null,
    ws: { status: wsStatus, gameId: wsGameId },
    queueSummary: summarizeQueues(tabId),
    lastCommentaryEvent: lastEvent
  };
}

async function continueQueue(tabId, gameId) {
  const tab = ensureTab(tabId);
  const q = tab.pendingQueues?.[gameId] || [];
  if (!q.length) return { ok: true, sent: 0 };

  // Default behavior requested: send queued MOVE_EVENTs to backend.
  // We'll open an EPHEMERAL websocket for that old game, send all, then close.
  const url = wsUrlForGame(gameId);

  return await new Promise((resolve) => {
    let socket;
    try {
      socket = new WebSocket(url);
    } catch (e) {
      return resolve({ ok: false, error: `Failed to create WebSocket for old queue: ${e?.message || String(e)}` });
    }

    let sent = 0;
    let done = false;

    const finish = (result) => {
      if (done) return;
      done = true;
      try {
        socket?.close();
      } catch {}
      resolve(result);
    };

    const pingTimer = setInterval(() => {
      try {
        if (socket.readyState === WebSocket.OPEN) socket.send("ping");
      } catch {}
    }, PING_INTERVAL_MS);

    socket.addEventListener("open", () => {
      // drain queue
      const toSend = q.splice(0, q.length);
      tab.pendingQueues[gameId] = []; // clear now
      for (const payload of toSend) {
        try {
          socket.send(safeJsonStringify(payload));
          sent++;
        } catch {
          // if send fails, re-queue remaining
          queueOldGameMove(tabId, gameId, payload);
        }
      }

      // close shortly after sending
      setTimeout(() => finish({ ok: true, sent }), 250);
    });

    socket.addEventListener("message", (ev) => {
      // accept commentary messages for that game too
      try {
        const data = typeof ev.data === "string" ? JSON.parse(ev.data) : null;
        if (data && data.event === "commentary_audio" && data.game_id) {
          pushCommentaryEvent(data.game_id, data);

          const payload = { ...data };
          if (payload.audio_url) payload.audio_url = resolveAudioUrl(payload.audio_url);
          forwardCommentaryAudioToOffscreen(payload);
        }
      } catch {}
    });

    socket.addEventListener("error", () => {
      try {
        clearInterval(pingTimer);
      } catch {}
      finish({ ok: false, error: "WebSocket error while continuing old queue.", sent });
    });

    socket.addEventListener("close", () => {
      try {
        clearInterval(pingTimer);
      } catch {}
      if (!done) finish({ ok: true, sent });
    });
  });
}

function clearQueue(tabId, gameId) {
  const tab = ensureTab(tabId);
  if (gameId) {
    tab.pendingQueues[gameId] = [];
    return;
  }
  tab.pendingQueues = {};
}

// ---- Startup: load stored config ----
loadBaseWsUrl();

// ---- Tab cleanup ----
chrome.tabs.onRemoved.addListener((tabId) => {
  try {
    closeWs(tabId);
  } catch {}
  try {
    delete state.tabs[tabId];
  } catch {}
});

// ---- Receive messages from content script AND popup ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Ignore messages that the background itself emitted to reach offscreen,
  // otherwise we'd re-handle and recurse.
  if (msg && typeof msg === "object" && msg.__from_bg) {
    return false;
  }

  // Handle popup -> background audio control (type-based; forwarded to offscreen)
  if (msg && typeof msg === "object" && msg.type && !msg.action) {
    (async () => {
      try {
        const res = await sendToOffscreen(msg);
        sendResponse(res || { ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();
    return true; // async
  }

  // Handle popup -> background actions
  if (msg && typeof msg === "object" && msg.action) {
    (async () => {
      try {
        switch (msg.action) {
          case "GET_STATUS": {
            const st = await buildStatusForActiveTab();
            sendResponse(st);
            return;
          }

          case "SET_BASE_WS_URL": {
            const url = typeof msg.baseWsUrl === "string" ? msg.baseWsUrl.trim() : "";
            if (!url) return sendResponse({ ok: false, error: "Empty baseWsUrl." });
            await setBaseWsUrl(url);
            const st = await buildStatusForActiveTab();
            sendResponse({ ok: true, baseWsUrl: state.baseWsUrl, status: st });
            return;
          }

          case "CONNECT_CURRENT_TAB": {
            const tab = await getActiveTab();
            if (!tab?.id) return sendResponse({ ok: false, error: "No active tab." });

            const tabId = tab.id;
            const tstate = ensureTab(tabId);

            // Prefer detected game id from content script
            let gameId = tstate.currentGameId;
            if (isLikelyLichessTab(tab)) {
              const res = await fetchLichessJsonFromTab(tabId);
              if (res.ok && res.data?.game_id) {
                tstate.lastDetected = res.data;
                tstate.currentGameId = res.data.game_id;
                gameId = res.data.game_id;
              }
            }

            const r = connectWs(tabId, gameId);
            sendResponse({
              ok: r.ok,
              ws: { status: ensureTab(tabId).ws?.status || "disconnected", gameId: ensureTab(tabId).ws?.gameId || null },
              error: r.error || null
            });
            return;
          }

          case "DISCONNECT": {
            const tab = await getActiveTab();
            if (!tab?.id) return sendResponse({ ok: false, error: "No active tab." });
            closeWs(tab.id);
            sendResponse({ ok: true });
            return;
          }

          case "GET_QUEUE": {
            const tab = await getActiveTab();
            if (!tab?.id) return sendResponse({ ok: false, error: "No active tab." });
            const tabId = tab.id;
            sendResponse({ ok: true, queueSummary: summarizeQueues(tabId), pendingQueues: ensureTab(tabId).pendingQueues });
            return;
          }

          case "CONTINUE_QUEUE": {
            const tab = await getActiveTab();
            if (!tab?.id) return sendResponse({ ok: false, error: "No active tab." });
            const tabId = tab.id;
            const gameId = typeof msg.gameId === "string" ? msg.gameId : "";
            if (!gameId) return sendResponse({ ok: false, error: "Missing gameId." });
            const r = await continueQueue(tabId, gameId);
            sendResponse(r);
            return;
          }

          case "CLEAR_QUEUE": {
            // NOTE: This is the popup's MOVE-QUEUE clear. Audio clear is type:"CLEAR_QUEUE".
            const tab = await getActiveTab();
            if (!tab?.id) return sendResponse({ ok: false, error: "No active tab." });
            const tabId = tab.id;
            const gameId = typeof msg.gameId === "string" ? msg.gameId : null;
            clearQueue(tabId, gameId);
            sendResponse({ ok: true, queueSummary: summarizeQueues(tabId) });
            return;
          }

          // Optional plumbing: popup can call this if you decide to display audio status.
          case "GET_AUDIO_STATUS": {
            const res = await sendToOffscreen({ type: "GET_AUDIO_STATUS" });
            sendResponse(res || { ok: true });
            return;
          }

          default:
            sendResponse({ ok: false, error: `Unknown action: ${msg.action}` });
        }
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || String(e) });
      }
    })();

    return true; // keep the message channel open for async
  }

  // Handle content script -> background move/game_switch events
  const tabId = sender?.tab?.id;
  if (!tabId || typeof tabId !== "number") {
    // ignore messages not from a tab
    return false;
  }

  const tab = ensureTab(tabId);
  const norm = normalizeIncoming(msg);

  if (norm.kind === "move") {
    const payload = norm.payload || {};
    // Ensure shape uses event:"move" (server wants JSON; we just pass through as-is)
    // But keep safety: fill ts if missing
    if (!payload.ts) payload.ts = Date.now();
    if (!payload.event) payload.event = "move";

    // Keep tab's current game id aligned if unset
    if (!tab.currentGameId && payload.game_id) tab.currentGameId = payload.game_id;

    // Forward only if move belongs to currently selected game; else queue
    sendMoveToBackend(tabId, payload);
    return false;
  }

  if (norm.kind === "game_switch") {
    const payload = norm.payload || {};
    const oldId = payload.old_game_id || payload.from_game_id || null;
    const newId = payload.new_game_id || payload.to_game_id || null;

    if (newId) {
      tab.currentGameId = newId;
    }

    // Ensure there's a bucket for old game, but DO NOT discard anything.
    if (oldId) {
      if (!tab.pendingQueues[oldId]) tab.pendingQueues[oldId] = [];
    }

    return false;
  }

  return false;
});