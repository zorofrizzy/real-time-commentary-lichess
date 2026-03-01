
# main.py
"""
FastAPI backend (no Kafka) for live chess move -> commentary text -> ElevenLabs audio.

WebSocket:
  ws://localhost:8000/ws/commentary/{game_id}

Client sends:
  - "ping" (text)
  - JSON move payload:
    {
      "event": "move",
      "game_id": "abc12345",
      "username": "Mihail2020",
      "move_number": 12,
      "snap": "Nf3",
      "ts": 1700000000000
    }

Server responds (to that same client only):
  {
    "event": "commentary_audio",
    "game_id": "abc12345",
    "move_number": 12,
    "latest_move": "Nf3",
    "commentary_text": "...",
    "audio_url": "/audio/<file>.mp3",   # may be omitted on ElevenLabs failure
    "created_at_ms": 1700000000000
  }
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

# --- External integrations ---
from google import genai
from elevenlabs.client import ElevenLabs

# ------------------
# Environment / paths
# ------------------

PROJECT_ROOT = Path(__file__).resolve().parent
load_dotenv(PROJECT_ROOT / ".env")  # safe if missing

AUDIO_DIR = PROJECT_ROOT / "audio"
AUDIO_DIR.mkdir(parents=True, exist_ok=True)

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
ELEVENLABS_API_KEY = os.getenv("ELEVENLABS_API_KEY", "").strip()

# Gemini model can be configured via env if desired
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-1.5-flash").strip()

# ElevenLabs optional config
ELEVENLABS_VOICE_ID = os.getenv("ELEVENLABS_VOICE_ID", "").strip()  # optional; defaults to provider default if empty

# ------------------
# Logging
# ------------------

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(levelname)s - %(name)s - %(message)s",
)
logger = logging.getLogger("commentary-backend")

# ------------------
# FastAPI app + CORS + static
# ------------------

app = FastAPI()

# Chrome extensions have origins like: chrome-extension://<extension_id>
# For MVP compatibility, allow all. You can tighten later using allow_origin_regex.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/audio", StaticFiles(directory=str(AUDIO_DIR)), name="audio")


# ------------------
# In-memory game state
# ------------------

@dataclass
class GameState:
    last_move_number: int = -1
    last_commentary_ts: float = 0.0
    is_first_commentary: bool = True


GAME_STATES: Dict[str, GameState] = {}
STATE_LOCK = asyncio.Lock()

# Cooldown: generate commentary only if
# - first commentary, OR
# - >= 3 moves since last commentary, OR
# - >= 10 seconds since last commentary
MIN_MOVES_BETWEEN_COMMENTARY = 3
MIN_SECONDS_BETWEEN_COMMENTARY = 10.0

# Basic payload size guard (bytes of incoming text frame)
MAX_INCOMING_TEXT_BYTES = 20_000


# ------------------
# Clients (lazy init)
# ------------------

_genai_client: Optional[genai.Client] = None
_eleven_client: Optional[ElevenLabs] = None


def get_genai_client() -> Optional[genai.Client]:
    global _genai_client
    if _genai_client is not None:
        return _genai_client
    if not GEMINI_API_KEY:
        logger.warning("GEMINI_API_KEY not set; Gemini generation will use fallback text.")
        return None
    _genai_client = genai.Client(api_key=GEMINI_API_KEY)
    return _genai_client


def get_eleven_client() -> Optional[ElevenLabs]:
    global _eleven_client
    if _eleven_client is not None:
        return _eleven_client
    if not ELEVENLABS_API_KEY:
        logger.warning("ELEVENLABS_API_KEY not set; audio generation will be skipped.")
        return None
    _eleven_client = ElevenLabs(api_key=ELEVENLABS_API_KEY)
    return _eleven_client


# ------------------
# Helpers
# ------------------

def now_ms() -> int:
    return int(time.time() * 1000)


def safe_int(value: Any) -> Optional[int]:
    try:
        if isinstance(value, bool):
            return None
        return int(value)
    except Exception:
        return None


def should_generate_commentary(state: GameState, move_number: int, now_s: float) -> bool:
    if state.is_first_commentary:
        return True
    moves_since = move_number - state.last_move_number
    seconds_since = now_s - state.last_commentary_ts
    return (moves_since >= MIN_MOVES_BETWEEN_COMMENTARY) or (seconds_since >= MIN_SECONDS_BETWEEN_COMMENTARY)


def build_gemini_prompt(*, snap: str, move_number: int, username: Optional[str]) -> str:
    mover = f" by {username}" if username else ""
    return (
        "You are a live chess broadcaster.\n"
        "Write hype, broadcast-style commentary for a single move.\n"
        "Rules:\n"
        "- 1–2 sentences max\n"
        "- Under 20 words total\n"
        "- No engine lines, no evaluations, no teaching\n"
        "- Plain text only\n\n"
        f"Move {move_number}{mover}: {snap}\n"
        "Commentary:"
    )


async def generate_commentary_text(*, snap: str, move_number: int, username: Optional[str]) -> str:
    client = get_genai_client()
    prompt = build_gemini_prompt(snap=snap, move_number=move_number, username=username)

    fallback = f"{snap} hits with real intent—this position just got sharper."
    if client is None:
        return fallback

    def _call() -> str:
        # genai client calls are synchronous; run in thread
        resp = client.models.generate_content(
            model=GEMINI_MODEL,
            contents=prompt,
        )
        text = getattr(resp, "text", None)
        if not text:
            return fallback
        # normalize whitespace and hard-cap length
        cleaned = " ".join(str(text).strip().split())
        # Keep it short; enforce "under 20 words" as best effort
        words = cleaned.split()
        if len(words) > 20:
            cleaned = " ".join(words[:20])
        return cleaned

    try:
        return await asyncio.to_thread(_call)
    except Exception as e:
        logger.warning("Gemini failure: %s", e, exc_info=True)
        return fallback


async def text_to_speech_mp3(commentary_text: str) -> Optional[str]:
    """
    Returns relative URL like /audio/<filename>.mp3, or None on failure.
    """
    client = get_eleven_client()
    if client is None:
        return None

    filename = f"{now_ms()}.mp3"
    out_path = AUDIO_DIR / filename

    def _call() -> None:
        # ElevenLabs SDK is sync; run in thread
        # API shapes differ across versions; this approach works for the modern client.
        # If your installed elevenlabs package differs, adjust here only.
        audio = client.text_to_speech.convert(
            voice_id=ELEVENLABS_VOICE_ID or None,
            text=commentary_text,
            model_id=os.getenv("ELEVENLABS_MODEL_ID", "eleven_multilingual_v2"),
            output_format="mp3_44100_128",
        )
        # `audio` is an iterator/bytes-like in many versions; write streaming.
        with open(out_path, "wb") as f:
            if isinstance(audio, (bytes, bytearray)):
                f.write(audio)
            else:
                for chunk in audio:
                    if chunk:
                        f.write(chunk)

    try:
        await asyncio.to_thread(_call)
        return f"/audio/{filename}"
    except Exception as e:
        logger.warning("ElevenLabs failure: %s", e, exc_info=True)
        # best effort cleanup
        try:
            if out_path.exists():
                out_path.unlink()
        except Exception:
            pass
        return None


def parse_move_payload(obj: Dict[str, Any], path_game_id: str) -> Optional[Dict[str, Any]]:
    """
    Validate and normalize the move payload.
    Returns normalized dict or None if invalid.
    """
    if obj.get("event") != "move":
        return None

    game_id = obj.get("game_id")
    if not isinstance(game_id, str) or not game_id:
        return None
    if game_id != path_game_id:
        # Client might send mismatched IDs; ignore to avoid cross-game confusion.
        return None

    snap = obj.get("snap")
    if not isinstance(snap, str) or not snap.strip():
        return None

    move_number = safe_int(obj.get("move_number"))
    if move_number is None or move_number < 0:
        return None

    username = obj.get("username")
    if username is not None and not isinstance(username, str):
        username = None

    return {
        "game_id": game_id,
        "snap": snap.strip(),
        "move_number": move_number,
        "username": (username.strip() if isinstance(username, str) and username.strip() else None),
    }


# ------------------
# Endpoints
# ------------------

@app.get("/health")
def health() -> Dict[str, str]:
    return {"status": "ok"}


@app.websocket("/ws/commentary/{game_id}")
async def ws_commentary(websocket: WebSocket, game_id: str) -> None:
    """
    Direct WebSocket-driven flow (no Kafka).

    - Accept connection
    - Maintain in-memory state per game_id
    - Handle:
        * "ping" (text) -> ignore or respond "pong"
        * JSON move payloads -> generate commentary+audio subject to dedupe+cooldown
    """
    await websocket.accept()
    logger.info("WS connected: game_id=%s", game_id)

    # Ensure state exists
    async with STATE_LOCK:
        GAME_STATES.setdefault(game_id, GameState())

    try:
        while True:
            # We accept either text frames (extension sends ping text)
            # or JSON objects (move payload).
            msg = await websocket.receive()

            # Guard: client disconnected
            if msg.get("type") == "websocket.disconnect":
                raise WebSocketDisconnect

            # Text message path
            if "text" in msg and msg["text"] is not None:
                text = msg["text"]
                if isinstance(text, str) and len(text.encode("utf-8", errors="ignore")) > MAX_INCOMING_TEXT_BYTES:
                    logger.warning("Dropping oversized text frame for game_id=%s", game_id)
                    continue

                if isinstance(text, str) and text.strip().lower() == "ping":
                    # optional pong for heartbeat
                    await websocket.send_text("pong")
                    continue

                # If it's text that might be JSON, attempt parse
                try:
                    obj = json.loads(text)
                    if isinstance(obj, dict):
                        await _handle_move_message(websocket, game_id, obj)
                except Exception:
                    # Invalid JSON -> ignore
                    continue
                continue

            # JSON message path (some clients use receive_json)
            if "bytes" in msg and msg["bytes"] is not None:
                # ignore binary frames for MVP
                continue

            if "json" in msg and msg["json"] is not None:
                obj = msg["json"]
                if isinstance(obj, dict):
                    await _handle_move_message(websocket, game_id, obj)

    except WebSocketDisconnect:
        logger.info("WS disconnected: game_id=%s", game_id)
    except Exception as e:
        logger.error("WS error game_id=%s: %s", game_id, e, exc_info=True)
    finally:
        # Optional cleanup: keep state (MVP) or prune.
        # We'll prune only if desired; leaving in memory is fine for MVP.
        try:
            await websocket.close()
        except Exception:
            pass


async def _handle_move_message(websocket: WebSocket, game_id: str, obj: Dict[str, Any]) -> None:
    normalized = parse_move_payload(obj, game_id)
    if normalized is None:
        return

    move_number: int = normalized["move_number"]
    snap: str = normalized["snap"]
    username: Optional[str] = normalized["username"]

    now_s = time.time()

    # Deduplicate + cooldown decisions under lock
    async with STATE_LOCK:
        state = GAME_STATES.setdefault(game_id, GameState())

        # Deduplicate: ignore if move_number <= last processed
        if move_number <= state.last_move_number:
            return

        # Determine whether to generate commentary for this move
        generate = should_generate_commentary(state, move_number, now_s)

        # Update last processed move regardless (so we don't re-handle earlier moves)
        state.last_move_number = move_number

        # If generating, update commentary timestamp flags now to prevent rapid repeats
        if generate:
            state.last_commentary_ts = now_s
            state.is_first_commentary = False

    if not generate:
        return

    # Generate commentary text (Gemini with fallback)
    commentary_text = await generate_commentary_text(
        snap=snap,
        move_number=move_number,
        username=username,
    )

    # Generate audio (ElevenLabs). On failure, omit audio_url.
    audio_url = await text_to_speech_mp3(commentary_text)

    payload: Dict[str, Any] = {
        "event": "commentary_audio",
        "game_id": game_id,
        "move_number": move_number,
        "latest_move": snap,
        "commentary_text": commentary_text,
        "created_at_ms": now_ms(),
    }
    if audio_url:
        payload["audio_url"] = audio_url

    await websocket.send_json(payload)