from __future__ import annotations

import hashlib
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
from urllib.parse import unquote, urlparse

HOST = os.getenv("RECOMMENDER_HOST", "0.0.0.0")
PORT = int(os.getenv("RECOMMENDER_PORT", "8090"))
DATA_DIR = Path(os.getenv("RECOMMENDER_DATA_DIR", "/data/recommender"))
MODEL_FILE = DATA_DIR / "model.json"
MAX_TRACKS = int(os.getenv("RECOMMENDER_MAX_TRACKS", "5000"))
MAX_TRANSITIONS_PER_TRACK = int(os.getenv("RECOMMENDER_MAX_TRANSITIONS_PER_TRACK", "150"))
FEATURE_BUCKETS = max(128, int(os.getenv("RECOMMENDER_FEATURE_BUCKETS", "2048")))

MODEL_VERSION = 2
MODEL_LOCK = threading.RLock()
MODEL: dict[str, Any] = {
    "version": MODEL_VERSION,
    "tracks": {},
    "transitions": {},
    "geo": {},
    "rooms": {},
    "featureDocumentFrequency": {},
    "documentCount": 0,
    "eventCount": 0,
}


def now_ms() -> int:
    return int(time.time() * 1000)


def stable_hash(value: str, length: int = 24) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:length]


def feature_hash(namespace: str, value: str) -> str:
    digest = hashlib.blake2s(f"{namespace}:{value}".encode("utf-8"), digest_size=8).hexdigest()
    return f"f{int(digest, 16) % FEATURE_BUCKETS}"


def source_provider(source: dict[str, Any]) -> str:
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


def source_identity(source: dict[str, Any]) -> str:
    provider = source_provider(source)
    if provider == "youtube":
        return str(source.get("externalId") or source.get("externalUrl") or source.get("url") or "")
    return str(source.get("url") or source.get("externalUrl") or "")


def track_key(source: dict[str, Any]) -> str:
    return stable_hash(f"{source_provider(source)}:{source_identity(source)}")


def filename_from_url(url: str) -> str:
    try:
        path = urlparse(url).path if "://" in url else url
        file_name = unquote(path.rstrip("/").split("/")[-1])
        return re.sub(r"\.[^/.]+$", "", file_name)
    except Exception:
        return re.sub(r"\.[^/.]+$", "", url)


def text_tokens(value: str) -> list[str]:
    normalized = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", value.lower())
    normalized = normalized.replace("&", " and ")
    normalized = re.sub(r"[^a-z0-9\s]", " ", normalized)
    return [part for part in normalized.split() if len(part) > 1 and not part.isdigit()]


def char_ngrams(value: str, n: int = 3) -> list[str]:
    compact = re.sub(r"[^a-z0-9]+", "", value.lower())
    if len(compact) <= n:
        return [compact] if compact else []
    return [compact[index : index + n] for index in range(len(compact) - n + 1)]


def vector_add(vector: dict[str, float], namespace: str, values: list[str], weight: float) -> None:
    for value in values:
        key = feature_hash(namespace, value)
        vector[key] = vector.get(key, 0.0) + weight


def build_feature_vector(source: dict[str, Any]) -> dict[str, float]:
    provider = source_provider(source)
    title = str(source.get("title") or filename_from_url(str(source.get("url", ""))) or "")
    artist = str(source.get("artist") or "")
    url_path = filename_from_url(str(source.get("url", "")))

    title_tokens = text_tokens(title)
    artist_tokens = text_tokens(artist)
    path_tokens = text_tokens(url_path)

    vector: dict[str, float] = {}
    vector_add(vector, "provider", [provider], 0.8)
    vector_add(vector, "artist", artist_tokens, 2.8)
    vector_add(vector, "title", title_tokens, 2.0)
    vector_add(vector, "path", path_tokens, 0.7)
    vector_add(vector, "title_ngram", char_ngrams(title), 0.25)

    duration = source.get("duration")
    if isinstance(duration, (int, float)) and duration > 0:
        duration_bucket = str(min(12, max(1, round(duration / 60))))
        vector_add(vector, "duration_minute_bucket", [duration_bucket], 0.4)

    return vector


def idf(feature: str) -> float:
    doc_count = max(1, int(MODEL.get("documentCount", 0)))
    df = int(MODEL.get("featureDocumentFrequency", {}).get(feature, 0))
    return math.log((doc_count + 1) / (df + 1)) + 1.0


def weighted_vector(vector: dict[str, float]) -> dict[str, float]:
    return {feature: value * idf(feature) for feature, value in vector.items()}


def cosine_similarity(left: dict[str, float], right: dict[str, float]) -> float:
    if not left or not right:
        return 0.0
    if len(left) > len(right):
        left, right = right, left
    dot = sum(value * right.get(feature, 0.0) for feature, value in left.items())
    left_norm = math.sqrt(sum(value * value for value in left.values()))
    right_norm = math.sqrt(sum(value * value for value in right.values()))
    if left_norm == 0 or right_norm == 0:
        return 0.0
    return dot / (left_norm * right_norm)


def bayesian_quality(track: dict[str, Any]) -> float:
    positives = (
        float(track.get("selectedPlays", 0)) * 1.4
        + float(track.get("autoplayPlays", 0)) * 0.45
        + float(track.get("completions", 0)) * 1.8
        + min(float(track.get("totalDwellMs", 0)) / 180000.0, 25.0) * 0.25
    )
    negatives = float(track.get("skips", 0)) * 1.8
    return (positives + 1.5) / (positives + negatives + 3.0)


def confidence_from_count(count: float) -> float:
    return 1.0 - math.exp(-max(0.0, count) / 12.0)


def location_buckets(location: Any) -> list[str]:
    if not isinstance(location, dict):
        return []
    country = str(location.get("countryCode") or "").upper()
    region = str(location.get("region") or "").strip().lower()
    city = str(location.get("city") or "").strip().lower()
    buckets = []
    if country:
        buckets.append(f"country:{country}")
    if country and region:
        buckets.append(f"region:{country}:{stable_hash(region, 12)}")
    if country and region and city:
        buckets.append(f"city:{country}:{stable_hash(region + ':' + city, 12)}")
    return buckets


def source_to_profile(source: dict[str, Any]) -> dict[str, Any]:
    provider = source_provider(source)
    title = str(source.get("title") or filename_from_url(str(source.get("url", ""))) or "Untitled")
    artist = str(source.get("artist") or "")
    features = build_feature_vector(source)
    key = track_key(source)
    return {
        "key": key,
        "provider": provider,
        "identityHash": stable_hash(source_identity(source), 20),
        "url": source.get("url", ""),
        "title": title,
        "artist": artist,
        "duration": source.get("duration"),
        "thumbnail": source.get("thumbnail"),
        "externalId": source.get("externalId"),
        "externalUrl": source.get("externalUrl"),
        "features": features,
        "plays": 0,
        "selectedPlays": 0,
        "autoplayPlays": 0,
        "completions": 0,
        "skips": 0,
        "totalDwellMs": 0,
        "lastPlayedAt": 0,
        "createdAt": now_ms(),
    }


def merge_track(source: dict[str, Any]) -> dict[str, Any]:
    incoming = source_to_profile(source)
    existing = MODEL["tracks"].get(incoming["key"])
    if existing is None:
        MODEL["documentCount"] = int(MODEL.get("documentCount", 0)) + 1
        df = MODEL.setdefault("featureDocumentFrequency", {})
        for feature in incoming["features"]:
            df[feature] = int(df.get(feature, 0)) + 1
        MODEL["tracks"][incoming["key"]] = incoming
        return incoming

    previous_features = set(existing.get("features", {}).keys())
    new_features = set(incoming["features"].keys())
    df = MODEL.setdefault("featureDocumentFrequency", {})
    for feature in new_features - previous_features:
        df[feature] = int(df.get(feature, 0)) + 1
    for feature in previous_features - new_features:
        next_value = max(0, int(df.get(feature, 0)) - 1)
        if next_value:
            df[feature] = next_value
        else:
            df.pop(feature, None)

    for field in ["provider", "identityHash", "url", "title", "artist", "duration", "thumbnail", "externalId", "externalUrl", "features"]:
        existing[field] = incoming[field]
    return existing


def load_model() -> None:
    global MODEL
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if not MODEL_FILE.exists():
        return
    try:
        with MODEL_FILE.open("r", encoding="utf-8") as handle:
            loaded = json.load(handle)
        if loaded.get("version") == MODEL_VERSION:
            MODEL = loaded
        else:
            print("[recommender] ignoring incompatible model version; starting fresh", flush=True)
    except Exception as exc:
        print(f"[recommender] could not load model: {exc}", flush=True)


def persist_model() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix="model-", suffix=".json", dir=DATA_DIR)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(MODEL, handle, ensure_ascii=False, indent=2)
    os.replace(tmp_name, MODEL_FILE)


def rebuild_feature_index() -> None:
    df: dict[str, int] = {}
    for track in MODEL.get("tracks", {}).values():
        for feature in track.get("features", {}):
            df[feature] = df.get(feature, 0) + 1
    MODEL["featureDocumentFrequency"] = df
    MODEL["documentCount"] = len(MODEL.get("tracks", {}))


def prune_model() -> None:
    tracks = MODEL["tracks"]
    if len(tracks) <= MAX_TRACKS:
        return
    keep = {
        key
        for key, _track in sorted(
            tracks.items(), key=lambda item: item[1].get("lastPlayedAt", item[1].get("createdAt", 0)), reverse=True
        )[:MAX_TRACKS]
    }
    for key in list(tracks.keys()):
        if key not in keep:
            del tracks[key]
    for from_key in list(MODEL["transitions"].keys()):
        if from_key not in keep:
            del MODEL["transitions"][from_key]
            continue
        ranked = sorted(MODEL["transitions"][from_key].items(), key=lambda item: item[1].get("positive", 0), reverse=True)
        MODEL["transitions"][from_key] = {
            key: stats for key, stats in ranked[:MAX_TRANSITIONS_PER_TRACK] if key in keep
        }
    for bucket in list(MODEL.get("geo", {}).keys()):
        bucket_tracks = MODEL["geo"][bucket]
        for key in list(bucket_tracks.keys()):
            if key not in keep:
                del bucket_tracks[key]
        if not bucket_tracks:
            del MODEL["geo"][bucket]
    rebuild_feature_index()


def add_geo_signal(track_key_value: str, location: Any, field: str, amount: float = 1.0) -> None:
    for bucket in location_buckets(location):
        stats = MODEL.setdefault("geo", {}).setdefault(bucket, {}).setdefault(track_key_value, {})
        stats[field] = float(stats.get(field, 0.0)) + amount


def update_transition(from_key: str, to_key: str, field: str, amount: float = 1.0) -> None:
    transition = MODEL.setdefault("transitions", {}).setdefault(from_key, {}).setdefault(to_key, {})
    transition[field] = float(transition.get(field, 0.0)) + amount


def record_play(payload: dict[str, Any]) -> dict[str, Any]:
    source = payload.get("source")
    if not isinstance(source, dict):
        raise ValueError("source must be an object")
    location = payload.get("location")
    room_id = str(payload.get("roomId") or "default")
    is_autoplay = bool(payload.get("isAutoplay"))
    started_at = int(payload.get("startedAtMs") or now_ms())

    with MODEL_LOCK:
        track = merge_track(source)
        track["plays"] = int(track.get("plays", 0)) + 1
        track["lastPlayedAt"] = started_at
        if is_autoplay:
            track["autoplayPlays"] = int(track.get("autoplayPlays", 0)) + 1
        else:
            track["selectedPlays"] = int(track.get("selectedPlays", 0)) + 1
        add_geo_signal(track["key"], location, "plays", 1.0)

        room_state = MODEL.setdefault("rooms", {}).setdefault(room_id, {})
        previous_key = room_state.get("currentTrackKey")
        if previous_key and previous_key != track["key"] and previous_key in MODEL["tracks"]:
            update_transition(previous_key, track["key"], "positive", 0.4 if is_autoplay else 1.0)
            add_geo_signal(track["key"], location, "transitionsIn", 1.0)
        room_state.update({"currentTrackKey": track["key"], "startedAtMs": started_at})

        MODEL["eventCount"] = int(MODEL.get("eventCount", 0)) + 1
        prune_model()
        persist_model()
        return {"ok": True, "trackKey": track["key"]}


def record_skip(payload: dict[str, Any]) -> dict[str, Any]:
    source = payload.get("source")
    if not isinstance(source, dict):
        raise ValueError("source must be an object")
    location = payload.get("location")
    played_ms = max(0, int(payload.get("playedMs") or 0))

    with MODEL_LOCK:
        track = merge_track(source)
        track["skips"] = int(track.get("skips", 0)) + 1
        track["totalDwellMs"] = int(track.get("totalDwellMs", 0)) + played_ms
        add_geo_signal(track["key"], location, "skips", 1.0)
        MODEL["eventCount"] = int(MODEL.get("eventCount", 0)) + 1
        persist_model()
        return {"ok": True, "trackKey": track["key"]}


def record_complete(payload: dict[str, Any]) -> dict[str, Any]:
    source = payload.get("source")
    if not isinstance(source, dict):
        raise ValueError("source must be an object")
    location = payload.get("location")
    played_ms = max(0, int(payload.get("playedMs") or 0))

    with MODEL_LOCK:
        track = merge_track(source)
        track["completions"] = int(track.get("completions", 0)) + 1
        track["totalDwellMs"] = int(track.get("totalDwellMs", 0)) + played_ms
        add_geo_signal(track["key"], location, "completions", 1.0)
        MODEL["eventCount"] = int(MODEL.get("eventCount", 0)) + 1
        persist_model()
        return {"ok": True, "trackKey": track["key"]}


def geo_score(track_key_value: str, location: Any) -> tuple[float, float]:
    weighted_score = 0.0
    weighted_count = 0.0
    weights = [0.15, 0.3, 0.55]
    for index, bucket in enumerate(location_buckets(location)):
        stats = MODEL.get("geo", {}).get(bucket, {}).get(track_key_value)
        if not stats:
            continue
        plays = float(stats.get("plays", 0.0))
        completions = float(stats.get("completions", 0.0))
        skips = float(stats.get("skips", 0.0))
        count = plays + completions + skips
        if count <= 0:
            continue
        quality = (plays + completions * 1.8 + 1.0) / (plays + completions * 1.8 + skips * 2.0 + 2.0)
        weight = weights[min(index, len(weights) - 1)]
        weighted_score += quality * weight * math.log1p(count)
        weighted_count += count * weight
    return weighted_score, weighted_count


def transition_score(seed_key: str, candidate_key: str) -> tuple[float, float]:
    stats = MODEL.get("transitions", {}).get(seed_key, {}).get(candidate_key)
    if not stats:
        return 0.0, 0.0
    positive = float(stats.get("positive", 0.0))
    negative = float(stats.get("negative", 0.0))
    count = positive + negative
    return math.log1p(positive) - math.log1p(negative) * 0.7, count


def score_candidate(seed: dict[str, Any], candidate: dict[str, Any], location: Any) -> dict[str, float]:
    seed_vector = weighted_vector(seed.get("features", {}))
    candidate_vector = weighted_vector(candidate.get("features", {}))
    content = cosine_similarity(seed_vector, candidate_vector)
    transition, transition_count = transition_score(seed["key"], candidate["key"])
    geo, geo_count = geo_score(candidate["key"], location)
    quality = bayesian_quality(candidate)
    positive_popularity = math.log1p(
        float(candidate.get("selectedPlays", 0)) * 1.4
        + float(candidate.get("autoplayPlays", 0)) * 0.4
        + float(candidate.get("completions", 0)) * 1.8
    )
    observations = (
        float(candidate.get("plays", 0))
        + float(candidate.get("completions", 0))
        + float(candidate.get("skips", 0))
        + transition_count
        + geo_count
    )
    exploration = math.sqrt(math.log1p(float(MODEL.get("eventCount", 0)) + 1.0) / (observations + 1.0))
    confidence = confidence_from_count(observations)
    score = (
        content * 0.38
        + transition * 0.26
        + quality * 0.16
        + geo * 0.12
        + positive_popularity * 0.05
        + exploration * 0.03
    )
    return {
        "score": score,
        "confidence": confidence,
        "content": content,
        "transition": transition,
        "quality": quality,
        "geo": geo,
        "exploration": exploration,
    }


def recommend(payload: dict[str, Any]) -> dict[str, Any]:
    seed_payload = payload.get("seed")
    candidates_payload = payload.get("candidates", [])
    if not isinstance(seed_payload, dict):
        raise ValueError("seed must be an object")
    if not isinstance(candidates_payload, list):
        raise ValueError("candidates must be an array")

    provider = payload.get("provider")
    location = payload.get("location")
    limit = max(1, min(100, int(payload.get("limit") or 10)))

    with MODEL_LOCK:
        seed = merge_track(seed_payload)
        ranked = []
        for candidate_source in candidates_payload:
            if not isinstance(candidate_source, dict):
                continue
            candidate = merge_track(candidate_source)
            if provider and candidate.get("provider") != provider:
                continue
            if candidate["key"] == seed["key"]:
                continue
            score = score_candidate(seed, candidate, location)
            enriched = dict(candidate_source)
            enriched["recommendation"] = {
                "trackKey": candidate["key"],
                "score": round(score["score"], 6),
                "confidence": round(score["confidence"], 6),
                "components": {
                    "content": round(score["content"], 6),
                    "transition": round(score["transition"], 6),
                    "quality": round(score["quality"], 6),
                    "geo": round(score["geo"], 6),
                    "exploration": round(score["exploration"], 6),
                },
            }
            ranked.append((score["score"], score["confidence"], enriched))
        persist_model()

    ranked.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return {"recommendations": [item[2] for item in ranked[:limit]]}


class Handler(BaseHTTPRequestHandler):
    server_version = "BeatSyncRecommender/2.0"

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
                self._json(
                    200,
                    {
                        "ok": True,
                        "version": MODEL_VERSION,
                        "tracks": len(MODEL["tracks"]),
                        "events": MODEL.get("eventCount", 0),
                    },
                )
            return
        self._json(404, {"error": "not found"})

    def do_POST(self) -> None:
        try:
            payload = self._read_json()
            if self.path == "/events/play":
                self._json(200, record_play(payload))
                return
            if self.path == "/events/skip":
                self._json(200, record_skip(payload))
                return
            if self.path == "/events/complete":
                self._json(200, record_complete(payload))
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
