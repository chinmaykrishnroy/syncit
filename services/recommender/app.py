from __future__ import annotations

import json
import math
import os
import re
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse, unquote

HOST = os.getenv("RECOMMENDER_HOST", "0.0.0.0")
PORT = int(os.getenv("RECOMMENDER_PORT", "8090"))
DATA_DIR = Path(os.getenv("RECOMMENDER_DATA_DIR", "/data/recommender"))
MODEL_FILE = DATA_DIR / "model.json"
MAX_TRACKS = int(os.getenv("RECOMMENDER_MAX_TRACKS", "5000"))
MAX_TRANSITIONS_PER_TRACK = int(os.getenv("RECOMMENDER_MAX_TRANSITIONS_PER_TRACK", "150"))

STOP_WORDS = {
    "a",
    "and",
    "audio",
    "best",
    "by",
    "feat",
    "ft",
    "full",
    "hd",
    "hq",
    "lyrics",
    "official",
    "remix",
    "song",
    "the",
    "video",
}

NON_ARTIST_CHANNEL_WORDS = {
    "channel",
    "entertainment",
    "films",
    "label",
    "lyrics",
    "media",
    "music",
    "official",
    "records",
    "songs",
    "topic",
    "tv",
    "vevo",
}

REGION_HINTS = {
    "indian": {
        "akshay",
        "arijit",
        "bollywood",
        "hindi",
        "ishtar",
        "katrina",
        "punjabi",
        "shreya",
        "tamil",
        "telugu",
        "tseries",
        "yrf",
        "zee",
    }
}

MODEL_LOCK = threading.RLock()
MODEL: dict[str, Any] = {
    "version": 1,
    "tracks": {},
    "transitions": {},
    "lastTrackByRoom": {},
}


def normalize_words(value: str) -> list[str]:
    value = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", value.lower())
    value = value.replace("&", " and ")
    value = re.sub(r"[^a-z0-9\s]", " ", value)
    words = [word.strip() for word in value.split()]
    return [word for word in words if len(word) > 1 and word not in STOP_WORDS and not word.isdigit()]


def strip_title_noise(value: str) -> str:
    value = re.sub(
        r"\([^)]*\b(official|audio|video|lyrics?|lyrical|visualizer|hd|hq|remaster(?:ed)?)\b[^)]*\)",
        " ",
        value,
        flags=re.I,
    )
    value = re.sub(
        r"\[[^\]]*\b(official|audio|video|lyrics?|lyrical|visualizer|hd|hq|remaster(?:ed)?)\b[^\]]*\]",
        " ",
        value,
        flags=re.I,
    )
    value = re.sub(r"\b(official|full)\s+(music\s+)?(video|audio|song)\b", " ", value, flags=re.I)
    value = re.sub(r"\b(lyrics?|lyrical|visualizer|remaster(?:ed)?|hd|hq|4k)\b", " ", value, flags=re.I)
    return re.sub(r"\s+", " ", value).strip()


def parse_artist_title(title: str) -> tuple[str, str]:
    clean = strip_title_noise(title)
    parts = [part.strip() for part in re.split(r"\s+-\s+|\s+\|\s+|\s+:\s+", clean) if part.strip()]
    if len(parts) >= 2:
        return parts[0], " - ".join(parts[1:])
    return "", clean or title.strip()


def provider_of(source: dict[str, Any]) -> str:
    provider = source.get("provider")
    if isinstance(provider, str) and provider:
        return provider
    url = str(source.get("url", ""))
    if "___yt-" in url:
        return "youtube"
    if url.startswith("/audio/"):
        return "library"
    if url.startswith("/uploads/"):
        return "upload"
    return "provider"


def filename_from_url(url: str) -> str:
    try:
        path = urlparse(url).path if "://" in url else url
        name = unquote(path.rstrip("/").split("/")[-1])
        return re.sub(r"\.[^/.]+$", "", name)
    except Exception:
        return re.sub(r"\.[^/.]+$", "", url)


def track_key(source: dict[str, Any]) -> str:
    provider = provider_of(source)
    if provider == "youtube":
        identity = source.get("externalId") or source.get("externalUrl") or source.get("url")
        return f"youtube:{identity}"
    return f"{provider}:{source.get('url', '')}"


def clean_source(source: dict[str, Any]) -> dict[str, Any]:
    provider = provider_of(source)
    title = str(source.get("title") or filename_from_url(str(source.get("url", ""))) or "Untitled")
    artist = str(source.get("artist") or ("Local library" if provider == "library" else provider))
    parsed_artist, parsed_title = parse_artist_title(title)
    artist_for_words = parsed_artist or artist
    title_for_words = parsed_title or title
    words = normalize_words(f"{artist_for_words} {title_for_words} {artist}")

    return {
        "key": track_key(source),
        "provider": provider,
        "url": source.get("url", ""),
        "title": title,
        "artist": artist,
        "duration": source.get("duration"),
        "thumbnail": source.get("thumbnail"),
        "externalId": source.get("externalId"),
        "externalUrl": source.get("externalUrl"),
        "plays": 0,
        "selectedPlays": 0,
        "autoplayPlays": 0,
        "skips": 0,
        "lastPlayedAt": 0,
        "words": words,
        "artistWords": normalize_words(artist_for_words),
        "titleWords": normalize_words(title_for_words),
        "regions": detect_regions(words),
    }


def detect_regions(words: list[str]) -> list[str]:
    word_set = set(words)
    return [region for region, hints in REGION_HINTS.items() if word_set.intersection(hints)]


def load_model() -> None:
    global MODEL
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not MODEL_FILE.exists():
        return
    try:
        with MODEL_FILE.open("r", encoding="utf-8") as handle:
            loaded = json.load(handle)
        if loaded.get("version") == 1:
            MODEL = loaded
    except Exception as exc:
        print(f"[recommender] Could not load model: {exc}", flush=True)


def persist_model() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix="model-", suffix=".json", dir=DATA_DIR)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(MODEL, handle, ensure_ascii=False, indent=2)
    os.replace(tmp_name, MODEL_FILE)


def prune_model() -> None:
    tracks = MODEL["tracks"]
    if len(tracks) <= MAX_TRACKS:
        return

    keep = {
        key
        for key, _track in sorted(
            tracks.items(), key=lambda item: item[1].get("lastPlayedAt", 0), reverse=True
        )[:MAX_TRACKS]
    }
    for key in list(tracks.keys()):
        if key not in keep:
            del tracks[key]
    for from_key in list(MODEL["transitions"].keys()):
        if from_key not in keep:
            del MODEL["transitions"][from_key]
            continue
        ranked = sorted(MODEL["transitions"][from_key].items(), key=lambda item: item[1], reverse=True)
        MODEL["transitions"][from_key] = {k: v for k, v in ranked[:MAX_TRANSITIONS_PER_TRACK] if k in keep}


def overlap_score(a: list[str], b: list[str]) -> float:
    if not a or not b:
        return 0.0
    b_set = set(b)
    return sum(1 for word in a if word in b_set) / max(1, min(len(a), len(b)))


def score_candidate(seed: dict[str, Any], candidate: dict[str, Any]) -> float:
    transitions = MODEL["transitions"].get(seed["key"], {})
    transition_score = float(transitions.get(candidate["key"], 0)) * 6.0
    artist_score = overlap_score(seed.get("artistWords", []), candidate.get("artistWords", [])) * 5.0
    title_score = overlap_score(seed.get("titleWords", []), candidate.get("titleWords", [])) * 2.0
    text_score = overlap_score(seed.get("words", []), candidate.get("words", [])) * 3.0
    popularity = math.log1p(candidate.get("selectedPlays", 0) * 2 + candidate.get("autoplayPlays", 0))
    recency = min(1.0, candidate.get("lastPlayedAt", 0) / max(time.time() * 1000, 1))
    duration = candidate.get("duration")
    duration_score = 0.5 if isinstance(duration, (int, float)) and 90 <= duration <= 600 else 0.0

    seed_regions = set(seed.get("regions", []))
    candidate_regions = set(candidate.get("regions", []))
    region_penalty = 0.0
    if seed_regions and candidate_regions and seed_regions.isdisjoint(candidate_regions):
        region_penalty = 3.0
    if not seed_regions and candidate_regions:
        region_penalty = 4.0

    return transition_score + artist_score + title_score + text_score + popularity + recency + duration_score - region_penalty


def record_play_event(payload: dict[str, Any]) -> dict[str, Any]:
    room_id = str(payload.get("roomId") or "default")
    source = payload.get("source")
    if not isinstance(source, dict):
        raise ValueError("source must be an object")

    incoming = clean_source(source)
    now_ms = int(time.time() * 1000)
    with MODEL_LOCK:
        existing = MODEL["tracks"].get(incoming["key"], incoming)
        existing.update(
            {
                "provider": incoming["provider"],
                "url": incoming["url"],
                "title": incoming["title"],
                "artist": incoming["artist"],
                "duration": incoming["duration"],
                "thumbnail": incoming["thumbnail"],
                "externalId": incoming["externalId"],
                "externalUrl": incoming["externalUrl"],
                "words": incoming["words"],
                "artistWords": incoming["artistWords"],
                "titleWords": incoming["titleWords"],
                "regions": incoming["regions"],
            }
        )
        existing["plays"] = int(existing.get("plays", 0)) + 1
        existing["lastPlayedAt"] = now_ms
        if payload.get("isAutoplay"):
            existing["autoplayPlays"] = int(existing.get("autoplayPlays", 0)) + 1
        else:
            existing["selectedPlays"] = int(existing.get("selectedPlays", 0)) + 1
        MODEL["tracks"][existing["key"]] = existing

        previous_key = MODEL["lastTrackByRoom"].get(room_id)
        if previous_key and previous_key != existing["key"] and previous_key in MODEL["tracks"]:
            MODEL["transitions"].setdefault(previous_key, {})
            MODEL["transitions"][previous_key][existing["key"]] = (
                int(MODEL["transitions"][previous_key].get(existing["key"], 0)) + 1
            )
        MODEL["lastTrackByRoom"][room_id] = existing["key"]

        prune_model()
        persist_model()

    return {"ok": True, "key": incoming["key"]}


def recommend(payload: dict[str, Any]) -> dict[str, Any]:
    seed_payload = payload.get("seed")
    candidates_payload = payload.get("candidates", [])
    if not isinstance(seed_payload, dict):
        raise ValueError("seed must be an object")
    if not isinstance(candidates_payload, list):
        raise ValueError("candidates must be an array")

    limit = max(1, min(100, int(payload.get("limit") or 10)))
    provider = payload.get("provider")
    seed = clean_source(seed_payload)
    candidate_sources = [candidate for candidate in candidates_payload if isinstance(candidate, dict)]

    with MODEL_LOCK:
        candidates = []
        for source in candidate_sources:
            candidate = clean_source(source)
            learned = MODEL["tracks"].get(candidate["key"])
            if learned:
                candidate.update(
                    {
                        "plays": learned.get("plays", 0),
                        "selectedPlays": learned.get("selectedPlays", 0),
                        "autoplayPlays": learned.get("autoplayPlays", 0),
                        "skips": learned.get("skips", 0),
                        "lastPlayedAt": learned.get("lastPlayedAt", 0),
                    }
                )
            if provider and candidate["provider"] != provider:
                continue
            candidates.append((score_candidate(seed, candidate), source, candidate))

    ranked = [
        original
        for _score, original, _candidate in sorted(candidates, key=lambda item: item[0], reverse=True)[:limit]
    ]
    return {"recommendations": ranked}


class Handler(BaseHTTPRequestHandler):
    server_version = "BeatSyncRecommender/1.0"

    def _json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("content-length", "0"))
        if length <= 0:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def do_GET(self) -> None:
        if self.path == "/health":
            with MODEL_LOCK:
                track_count = len(MODEL["tracks"])
            self._json(200, {"ok": True, "tracks": track_count})
            return
        self._json(404, {"error": "not found"})

    def do_POST(self) -> None:
        try:
            payload = self._read_json()
            if self.path == "/events/play":
                self._json(200, record_play_event(payload))
                return
            if self.path == "/recommend":
                self._json(200, recommend(payload))
                return
            self._json(404, {"error": "not found"})
        except Exception as exc:
            self._json(400, {"error": str(exc)})

    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"[recommender] {self.address_string()} - {fmt % args}", flush=True)


def main() -> None:
    load_model()
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    print(f"[recommender] listening on {HOST}:{PORT}", flush=True)
    print(f"[recommender] model path: {MODEL_FILE}", flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
