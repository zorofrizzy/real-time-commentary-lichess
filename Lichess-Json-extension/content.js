// content.js
// Lichess content script — emits "move" messages for each new ply on live games (game pages and /tv).
// Emits payload:
// {
//   event: "move",
//   game_id,
//   username: null | "<playername>",
//   move_number: <fullmove count, 1-based>,
//   snap: "<latest SAN>",
//   ts: Date.now()
// }
//
// Additional messages:
// - { event: "game_switch", old_game_id, new_game_id, old_moves_count, ts }
// - GET_LICHESS_JSON request/response kept for popup compatibility

(() => {
  'use strict';

  // ------ Utilities ------
  function nowMs() { return Date.now(); }

  // Return first path segment that looks like a game id (8 alnum)
  function getGameIdFromPath() {
    const seg = location.pathname.split('/').filter(Boolean)[0];
    if (!seg) return null;
    if (/^[A-Za-z0-9]{8}$/.test(seg)) return seg;
    return null;
  }

  // Try several strategies to get game id (game page, analysis link inside rm6, tv)
  function getGameId() {
    // 1) Path
    const pathId = getGameIdFromPath();
    if (pathId) return pathId;

    // 2) Look for rm6 anchor or .game__meta a that links to the game
    const aSelectors = [
      "rm6 a[href^='/']",
      ".game__meta a[href^='/']",
      "a[href*='/game/']",
      "a[href^='/@/']" // fallback (user profile)
    ];
    for (const sel of aSelectors) {
      const a = document.querySelector(sel);
      if (!a) continue;
      const href = a.getAttribute('href') || '';
      // pattern /<gameId> or /<gameId>/...
      const m = href.match(/^\/([A-Za-z0-9]{8})\b/);
      if (m) return m[1];
    }

    // 3) TV pages often include data attributes or links to the current game; search for data-game-id
    const dataEl = document.querySelector("[data-game-id], [data-id]");
    if (dataEl) {
      return dataEl.getAttribute("data-game-id") || dataEl.getAttribute("data-id") || null;
    }

    return null;
  }

  function readPlayerByColor(color) {
    // Try a few selectors used on Lichess game UI
    const selectors = [
      `.player.is.${color}`,
      `.player.${color}`,
      `.game__meta__players .player.is.${color}`,
      `.game__players .player.${color}`
    ];
    for (const sel of selectors) {
      const root = document.querySelector(sel);
      if (!root) continue;

      const userLink = root.querySelector("a.user-link") || root.querySelector("a");
      const name = userLink ? (userLink.textContent || "").trim() : (root.textContent || "").trim();
      const ratingEl = root.querySelector(".rating") || root.querySelector(".user-rating") || root.querySelector(".rating__num");
      const rating = ratingEl ? Number((ratingEl.textContent || "").replace(/[()]/g, "").trim()) : null;
      const href = userLink ? userLink.getAttribute("href") : null;
      return {
        color,
        name: name || null,
        rating: Number.isFinite(rating) ? rating : null,
        href: href || null,
        url: href ? new URL(href, location.origin).toString() : null
      };
    }

    // fallback: try to find players area and guess first/second name
    const players = document.querySelectorAll(".players .player, .game__meta__players .player");
    if (players && players.length >= 2) {
      const idx = color === 'white' ? 0 : 1;
      const node = players[idx];
      if (node) {
        const name = (node.querySelector("a.user-link")?.textContent || node.textContent || "").trim();
        const rating = node.querySelector(".rating") ? Number(node.querySelector(".rating").textContent.replace(/[()]/g,"").trim()) : null;
        const href = node.querySelector("a")?.getAttribute("href") || null;
        return { color, name: name || null, rating: Number.isFinite(rating) ? rating : null, href, url: href ? new URL(href, location.origin).toString() : null };
      }
    }

    return null;
  }

  function readGameType() {
    // tries to get time control, rated, variant from UI
    const candidates = [
      ".game__meta__infos .setup",
      ".game__meta__infos",
      ".game__meta .setup",
      ".setup"
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      if (el && el.textContent && el.textContent.trim().length) {
        return el.textContent.replace(/\s+/g, " ").trim();
      }
    }
    // tv pages may show type in header
    const tvEl = document.querySelector(".tv .header, .tv__game .header");
    if (tvEl && tvEl.textContent) return tvEl.textContent.trim();
    return null;
  }

  function readMovesFromRm6() {
    // Preferred approach: rm6 kwdb elements contain SAN moves
    const rm6 = document.querySelector("rm6");
    if (rm6) {
      const kw = rm6.querySelectorAll("kwdb");
      if (kw && kw.length) {
        return [...kw].map(n => (n.textContent || "").trim()).filter(Boolean);
      }
    }

    // fallback: lichess sometimes uses .moves or .move-list structures
    const fallbackMoveNodes = document.querySelectorAll(".moves .move, .move-list .move, .move");
    if (fallbackMoveNodes && fallbackMoveNodes.length) {
      return [...fallbackMoveNodes].map(n => (n.textContent || "").trim()).filter(Boolean);
    }

    // Another fallback: text inside .moves or .moves-list
    const movesText = document.querySelector(".moves, .move-list, .moves-list");
    if (movesText) {
      const text = movesText.textContent || "";
      // crude split by whitespace and filter tokens that look like SAN (skip numbers and results)
      const tokens = text.split(/\s+/).filter(Boolean);
      // remove numeric tokens like "1.", "2.", etc and results like "1-0"
      return tokens.filter(t => !/^\d+\.+$/.test(t) && !/^[01\-x]+$/.test(t));
    }

    return [];
  }

  // Build a "snapshot string" like "1. e4 e5 2. Nf3 Nc6"
  function buildSnapString(moves) {
    if (!moves || !moves.length) return "";
    const parts = [];
    for (let i = 0; i < moves.length; i += 2) {
      const full = Math.floor(i / 2) + 1;
      const w = moves[i] || "";
      const b = moves[i + 1] || "";
      parts.push(`${full}. ${w}${b ? " " + b : ""}`);
    }
    return parts.join(" ").trim();
  }

  // fullmove number (1-based) equal to Math.ceil(totalPlies/2)
  function computeFullmoveCount(moves) {
    return moves && moves.length ? Math.ceil(moves.length / 2) : 0;
  }

  // Stable-ish hash of the important bits
  function hashState(state) {
    // only include fields that matter to move emission
    return JSON.stringify({
      game_id: state.game_id,
      lastMove: state.moves?.[state.moves.length - 1] || null,
      plyCount: state.moves?.length || 0
    });
  }

  function buildFullState() {
    const game_id = getGameId();
    const white = readPlayerByColor("white");
    const black = readPlayerByColor("black");
    const game_type = readGameType();
    const moves = readMovesFromRm6();
    const snap = buildSnapString(moves);
    const move_number = computeFullmoveCount(moves); // fullmove
    const latestSAN = moves.length ? moves[moves.length - 1] : null;

    // payload for external GET_LICHESS_JSON compatibility
    const move_payload = {
      event: "move",
      game_id,
      username: null,
      move_number: move_number,
      snap: latestSAN,
      ts: nowMs()
    };

    return {
      game_id,
      white,
      black,
      game_type,
      moves,
      snap,
      move_payload
    };
  }

  // ------ Emission logic ------
  let lastHash = null;
  // last emitted ply index (0-based). If -1 then nothing emitted.
  let lastEmittedPly = -1;
  // last seen game id
  let lastGameId = null;

  function sendMessageToBackground(obj) {
    try {
      // use chrome.runtime.sendMessage
      chrome.runtime.sendMessage(obj, (resp) => {
        // optional callback — swallow errors gracefully
        const err = chrome.runtime.lastError;
        if (err) {
          // console.debug("sendMessage error:", err.message);
        }
        // you can log response if needed
        // console.debug("bg resp", resp);
      });
    } catch (e) {
      // ignore in case runtime unavailable
      // console.debug("sendMessage exception", e);
    }
  }

  // Build and send one move event for plyIndex (0-based)
  function emitPlyAtIndex(state, plyIndex) {
    const moves = state.moves || [];
    if (plyIndex < 0 || plyIndex >= moves.length) return;

    const san = moves[plyIndex] || null;
    const fullmove = Math.ceil((plyIndex + 1) / 2);
    // determine username (mover). White moves on even indices (0,2,4), black on odd (1,3,...)
    const mover = (plyIndex % 2 === 0) ? (state.white?.name || null) : (state.black?.name || null);

    const payload = {
      event: "move",
      game_id: state.game_id || null,
      username: mover || null,
      move_number: fullmove,
      snap: san,
      ts: nowMs()
    };

    sendMessageToBackground(payload);
    // also emit a local window event (optional, useful for debugging)
    try {
      window.dispatchEvent(new CustomEvent("lichess_move_emitted", { detail: payload }));
    } catch (e) {}

    // For debugging:
    // console.debug("emitted move", payload);
  }

  // Called when we detect a change (MutationObserver)
  function handleChangeDetected() {
    const state = buildFullState();
    const h = hashState(state);

    // game switch
    if (lastGameId !== null && state.game_id && lastGameId !== state.game_id) {
      // notify about game switch: background can queue the previous game's events
      sendMessageToBackground({
        event: "game_switch",
        old_game_id: lastGameId,
        new_game_id: state.game_id,
        old_moves_count: (state.moves || []).length,
        ts: nowMs()
      });
      // reset lastEmittedPly so we can optionally emit history or future-only depending on background choice
      // by default we will NOT re-emit old plies; background can request history via GET_LICHESS_JSON if needed
      lastEmittedPly = -1;
    }

    // If no previous hash, initialize
    if (lastHash === null) {
      lastHash = h;
      lastGameId = state.game_id || null;
      // If there are existing moves, we assume the user decided to not emit history by default (emit_future_only).
      // But we still set lastEmittedPly to current last ply so only future moves are emitted.
      lastEmittedPly = (state.moves && state.moves.length) ? (state.moves.length - 1) : -1;
      return;
    }

    if (h === lastHash) {
      // nothing changed
      lastGameId = state.game_id || lastGameId;
      return;
    }

    // changed: compute newly added plies
    const totalPlies = state.moves ? state.moves.length : 0;
    // If lastEmittedPly is -1 but we had previous hash, set to previous ply count - 1 if we want to avoid re-emitting history
    // New plies are indices (lastEmittedPly+1) .. (totalPlies-1)
    const start = Math.max(lastEmittedPly + 1, 0);
    for (let i = start; i < totalPlies; i++) {
      emitPlyAtIndex(state, i);
      lastEmittedPly = i;
    }

    lastHash = h;
    lastGameId = state.game_id || lastGameId;
  }

  // ------ MutationObserver setup ------
  function setupObservers() {
    // target likely move list container(s)
    const candidates = [
      document.querySelector("rm6"),
      document.querySelector(".moves"),
      document.querySelector(".move-list"),
      document.querySelector(".game__meta__players"),
      document.querySelector(".game__meta__infos"),
      document.body
    ].filter(Boolean);

    const observer = new MutationObserver((mutations) => {
      // Debounce small bursts by scheduling a single tick
      if (window.__lichess_change_pending) return;
      window.__lichess_change_pending = true;
      setTimeout(() => {
        try {
          handleChangeDetected();
        } catch (e) {
          // ignore
          // console.debug("handleChangeDetected error", e);
        }
        window.__lichess_change_pending = false;
      }, 50);
    });

    for (const t of candidates) {
      try {
        observer.observe(t, { subtree: true, childList: true, characterData: true, attributes: true });
      } catch (e) {
        // some nodes might throw, ignore
      }
    }

    // Also run a periodic check in case some updates aren't caught by MutationObserver
    setInterval(() => {
      try {
        handleChangeDetected();
      } catch (e) {}
    }, 2000);
  }

  // Init
  try {
    // ensure existing GET_LICHESS_JSON listener stays active:
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg?.type === "GET_LICHESS_JSON") {
        try {
          const data = buildFullState();
          // changed flag: whether we've seen any changes since last GET (we treat lastHash comparison)
          const changed = (hashState(data) !== lastHash);
          // mark as not dirty since caller pulled current state
          lastHash = hashState(data);
          lastEmittedPly = (data.moves && data.moves.length) ? (data.moves.length - 1) : -1;
          sendResponse({ ok: true, changed, data });
        } catch (e) {
          sendResponse({ ok: false, error: e?.message || String(e) });
        }
        return true;
      }
    });
  } catch (e) {
    // ignore
  }

  // Start observers after idle
  setTimeout(() => {
    try {
      // initialize state once
      handleChangeDetected();
      setupObservers();
    } catch (e) {
      // ignore
    }
  }, 700);

  // Expose a small API on window for debugging if needed
  try {
    window.__lichess_move_agent = {
      getState: buildFullState,
      lastHash: () => lastHash,
      lastEmittedPly: () => lastEmittedPly
    };
  } catch (e) {}

})();