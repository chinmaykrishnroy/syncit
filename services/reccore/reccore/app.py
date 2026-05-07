"""
RecCore — Drop-in replacement for the beatsync recommender service.

Backward-compatible API (same as old recommender on port 8090):
  GET  /health
  POST /events/play
  POST /events/skip
  POST /events/complete
  POST /recommend

Additional RecCore endpoints:
  GET  /reccore/stats          — system phase, interaction counts, metrics
  GET  /reccore/recommend      — full ML pipeline (user_id + seed)
  GET  /reccore/dashboard      — HTML dashboard showing system status

Under the hood:
  - PostgreSQL + pgvector for storage & ANN search (HNSW)
  - Redis for user embedding cache
  - Inline event processing (no NATS needed for <100K interactions)
  - Bootstrap mode until sufficient interaction data accumulates
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from uuid import UUID, uuid4

import asyncpg
import numpy as np
import redis.asyncio as aioredis
from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse

logging.basicConfig(level=logging.INFO, format="[reccore] %(levelname)s %(message)s")
logger = logging.getLogger("reccore")

# ─────────────────────────────────────────────────────────
# Configuration from environment
# ─────────────────────────────────────────────────────────

HOST = os.getenv("RECOMMENDER_HOST", "0.0.0.0")
PORT = int(os.getenv("RECOMMENDER_PORT", "8090"))
PG_DSN = os.getenv(
    "RECCORE_PG_DSN", "postgresql://reccore:reccore@reccore-db:5432/reccore"
)
REDIS_URL = os.getenv("RECCORE_REDIS_URL", "redis://reccore-redis:6379")

EMBEDDING_DIM = 128
REDIS_USER_EMB_PREFIX = "user_emb:"
REDIS_USER_EMB_TTL = 86400

# ─────────────────────────────────────────────────────────
# ML: Embedding computation (feature hashing → pgvector)
# ─────────────────────────────────────────────────────────


def _hash_token(token: str, dim: int = EMBEDDING_DIM) -> int:
    """Deterministic hash of a string to a bucket index."""
    return int(hashlib.md5(token.encode()).hexdigest(), 16) % dim


def _hash_sign(token: str) -> float:
    """Deterministic +1 or -1 for a token (reduces collision bias)."""
    return 1.0 if int(hashlib.sha1(token.encode()).hexdigest(), 16) % 2 == 0 else -1.0


def compute_item_embedding(
    title: str, artist: str, duration_ms: int = 0, tags: list[str] | None = None
) -> np.ndarray:
    """
    Compute a 128-dim item embedding using feature hashing.
    No training needed — deterministic from metadata.

    Components (each occupying a portion of the 128-dim vector):
      [0:64]   — title token hashes (TF-IDF-like)
      [64:96]  — artist token hashes
      [96:112] — tag hashes
      [112:128] — numeric features (duration, etc.)
    """
    emb = np.zeros(EMBEDDING_DIM, dtype=np.float32)

    # Title tokens → dimensions 0:64
    title_tokens = text_tokens(title)
    for tok in title_tokens:
        idx = _hash_token(f"title:{tok}") % 64
        emb[idx] += _hash_sign(f"title:{tok}") * (
            1.0 / math.sqrt(max(1, len(title_tokens)))
        )

    # Artist tokens → dimensions 64:96
    artist_tokens = text_tokens(artist)
    for tok in artist_tokens:
        idx = 64 + (_hash_token(f"artist:{tok}") % 32)
        emb[idx] += _hash_sign(f"artist:{tok}") * (
            1.0 / math.sqrt(max(1, len(artist_tokens)))
        )

    # Tag hashes → dimensions 96:112
    for tag in tags or []:
        idx = 96 + (_hash_token(f"tag:{tag.lower()}") % 16)
        emb[idx] += _hash_sign(f"tag:{tag.lower()}") * 0.5

    # Numeric features → dimensions 112:128
    if duration_ms > 0:
        # Normalize duration: most songs 60s-600s → map to [-1, 1]
        dur_norm = (min(duration_ms, 600_000) / 300_000) - 1.0
        emb[112] = dur_norm
        # Duration bucket (short/medium/long)
        if duration_ms < 120_000:
            emb[113] = 1.0  # short
        elif duration_ms < 300_000:
            emb[114] = 1.0  # medium
        else:
            emb[115] = 1.0  # long

    # L2 normalize
    norm = np.linalg.norm(emb)
    if norm > 1e-8:
        emb /= norm
    return emb


def cosine_similarity(a: np.ndarray, b: np.ndarray) -> float:
    """Cosine similarity between two vectors."""
    dot = float(np.dot(a, b))
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na < 1e-8 or nb < 1e-8:
        return 0.0
    return dot / (na * nb)


async def compute_user_embedding(user_id: UUID) -> np.ndarray | None:
    """
    Compute user preference embedding = weighted average of item embeddings
    from the user's positive interactions (completions, replays weighted higher).

    Cached in Redis for 24h. Returns None if user has no interactions.
    """
    # Check Redis cache first
    if state.redis:
        try:
            cached = await state.redis.get(f"{REDIS_USER_EMB_PREFIX}{user_id}")
            if cached:
                return np.frombuffer(cached, dtype=np.float32).copy()
        except Exception:
            pass

    if not state.pg or not state.schema_applied:
        return None

    # Fetch user's recent positive interactions with item embeddings
    rows = await state.pg.fetch(
        """
        SELECT i.embedding, ix.computed_weight,
               EXTRACT(EPOCH FROM (NOW() - ix.event_ts)) / 86400.0 AS days_ago
        FROM interactions ix
        JOIN items i ON i.item_id = ix.item_id
        WHERE ix.user_id = $1
          AND i.embedding IS NOT NULL
          AND ix.computed_weight > 0
          AND ix.event_ts > NOW() - INTERVAL '90 days'
        ORDER BY ix.event_ts DESC
        LIMIT 200
        """,
        user_id,
    )

    if not rows:
        return None

    # Weighted average with time decay
    total_weight = 0.0
    emb_sum = np.zeros(EMBEDDING_DIM, dtype=np.float32)
    for row in rows:
        if row["embedding"] is None:
            continue
        item_emb = np.array(json.loads(row["embedding"]), dtype=np.float32)
        w = apply_time_decay(float(row["computed_weight"]), float(row["days_ago"]))
        emb_sum += item_emb * w
        total_weight += abs(w)

    if total_weight < 1e-8:
        return None

    user_emb = emb_sum / total_weight
    norm = np.linalg.norm(user_emb)
    if norm > 1e-8:
        user_emb /= norm

    # Cache in Redis
    if state.redis:
        try:
            await state.redis.setex(
                f"{REDIS_USER_EMB_PREFIX}{user_id}",
                REDIS_USER_EMB_TTL,
                user_emb.tobytes(),
            )
        except Exception:
            pass

    # Also store in user_profiles
    try:
        await state.pg.execute(
            """
            UPDATE user_profiles
            SET preference_embedding = $1, updated_at = NOW()
            WHERE user_id = $2
            """,
            json.dumps(user_emb.tolist()),
            user_id,
        )
    except Exception:
        pass

    return user_emb


async def get_or_compute_item_embedding(
    item_id: UUID, title: str, artist: str, duration_ms: int, tags: list[str] | None
) -> np.ndarray:
    """Get embedding from DB or compute and store it."""
    if state.pg and state.schema_applied:
        row = await state.pg.fetchval(
            "SELECT embedding FROM items WHERE item_id = $1 AND embedding IS NOT NULL",
            item_id,
        )
        if row:
            return np.array(json.loads(row), dtype=np.float32)

    emb = compute_item_embedding(title, artist, duration_ms, tags)

    if state.pg and state.schema_applied:
        try:
            await state.pg.execute(
                "UPDATE items SET embedding = $1, indexed_at = NOW() WHERE item_id = $2",
                json.dumps(emb.tolist()),
                item_id,
            )
        except Exception as e:
            logger.warning(f"Failed to store item embedding: {e}")

    return emb


# ─────────────────────────────────────────────────────────
# ML: Background training loop
# ─────────────────────────────────────────────────────────

_training_task = None


async def _training_loop():
    """
    Periodic background task that:
    1. Computes embeddings for items that don't have them
    2. Recomputes user embeddings for active users
    3. Refreshes the geo_trending materialized view
    4. Updates item skip rates from recent data
    """
    import asyncio

    while True:
        try:
            if not state.pg or not state.schema_applied:
                await asyncio.sleep(30)
                continue

            total = (
                await state.pg.fetchval(
                    "SELECT value FROM system_stats WHERE key='total_interactions'"
                )
                or 0
            )

            # Determine interval based on phase
            if total >= SYSTEM_ACTIVE_THRESHOLD:
                interval = 300  # 5 min (mature)
            elif total >= SYSTEM_WARM_THRESHOLD:
                interval = 900  # 15 min (active)
            elif total >= SYSTEM_COLD_THRESHOLD:
                interval = 1800  # 30 min (warm)
            else:
                interval = 3600  # 60 min (cold)

            # Step 1: Compute missing item embeddings
            missing = await state.pg.fetch("""
                SELECT item_id, title, artist, duration_ms, tags
                FROM items
                WHERE embedding IS NULL
                LIMIT 500
                """)
            emb_count = 0
            for row in missing:
                emb = compute_item_embedding(
                    row["title"], row["artist"], row["duration_ms"], row["tags"]
                )
                await state.pg.execute(
                    "UPDATE items SET embedding = $1, indexed_at = NOW() WHERE item_id = $2",
                    json.dumps(emb.tolist()),
                    row["item_id"],
                )
                emb_count += 1

            if emb_count > 0:
                logger.info(f"[training] Computed {emb_count} item embeddings")

            # Step 2: Recompute user embeddings for recently active users
            active_users = await state.pg.fetch("""
                SELECT DISTINCT user_id FROM interactions
                WHERE event_ts > NOW() - INTERVAL '24 hours'
                LIMIT 100
                """)
            user_count = 0
            for row in active_users:
                await compute_user_embedding(row["user_id"])
                user_count += 1

            if user_count > 0:
                logger.info(f"[training] Recomputed {user_count} user embeddings")

            # Step 3: Update skip rates
            await state.pg.execute("""
                UPDATE items SET global_skip_rate = COALESCE(sub.skip_rate, 0)
                FROM (
                    SELECT item_id,
                           COUNT(*) FILTER (WHERE event = 'skip')::REAL
                           / NULLIF(COUNT(*), 0) AS skip_rate
                    FROM interactions
                    WHERE event_ts > NOW() - INTERVAL '7 days'
                    GROUP BY item_id
                ) sub
                WHERE items.item_id = sub.item_id
                """)

            # Step 4: Refresh geo_trending (if it has data)
            try:
                await state.pg.execute(
                    "REFRESH MATERIALIZED VIEW CONCURRENTLY geo_trending"
                )
            except Exception:
                try:
                    await state.pg.execute("REFRESH MATERIALIZED VIEW geo_trending")
                except Exception:
                    pass  # Empty view, will work once data exists

            # Step 5: Update cold_start_mode for users
            await state.pg.execute(
                """
                UPDATE user_profiles SET cold_start_mode = FALSE, updated_at = NOW()
                WHERE cold_start_mode = TRUE
                  AND interaction_count >= $1
                """,
                USER_BOOTSTRAP_THRESHOLD,
            )

            logger.info(
                f"[training] Cycle complete (phase={'mature' if total >= SYSTEM_ACTIVE_THRESHOLD else 'active' if total >= SYSTEM_WARM_THRESHOLD else 'warm' if total >= SYSTEM_COLD_THRESHOLD else 'cold'}, "
                f"items_embedded={emb_count}, users_updated={user_count}, next_in={interval}s)"
            )

            await asyncio.sleep(interval)

        except Exception as e:
            logger.error(f"[training] Error: {e}")
            await asyncio.sleep(60)


# ─────────────────────────────────────────────────────────
# Phase thresholds
# ─────────────────────────────────────────────────────────

USER_BOOTSTRAP_THRESHOLD = 30
SYSTEM_COLD_THRESHOLD = 1_000
SYSTEM_WARM_THRESHOLD = 50_000
SYSTEM_ACTIVE_THRESHOLD = 1_000_000

# ─────────────────────────────────────────────────────────
# Interaction weights
# ─────────────────────────────────────────────────────────


def compute_weight(event_type: str, position_ms: int, completion_pct: float) -> float:
    match event_type:
        case "replay":
            return 1.5
        case "share":
            return 1.2
        case "download":
            return 1.0
        case "dislike":
            return -1.5
        case "skip":
            if position_ms <= 10_000:
                return -1.0
            elif position_ms <= 30_000:
                return -0.5
            else:
                return -0.3
        case "play_complete":
            if completion_pct >= 80:
                return 0.7
            elif completion_pct >= 50:
                return 0.3
            elif completion_pct >= 20:
                return 0.1
            else:
                return -0.1
        case _:
            return 0.0


def apply_time_decay(weight: float, days_since: float) -> float:
    return weight * math.exp(-0.01 * days_since)


# ─────────────────────────────────────────────────────────
# Heuristic scoring (used alongside ML, replaces old recommender logic)
# ─────────────────────────────────────────────────────────


def text_tokens(value: str) -> list[str]:
    normalized = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", value.lower())
    normalized = normalized.replace("&", " and ")
    normalized = re.sub(r"[^a-z0-9\s]", " ", normalized)
    return [p for p in normalized.split() if len(p) > 1 and not p.isdigit()]


def token_similarity(a: str, b: str) -> float:
    tokens_a = set(text_tokens(a))
    tokens_b = set(text_tokens(b))
    if not tokens_a or not tokens_b:
        return 0.0
    return len(tokens_a & tokens_b) / math.sqrt(len(tokens_a) * len(tokens_b))


# ─────────────────────────────────────────────────────────
# App state
# ─────────────────────────────────────────────────────────


class AppState:
    pg: Optional[asyncpg.Pool] = None
    redis: Optional[aioredis.Redis] = None
    ready: bool = False
    schema_applied: bool = False


state = AppState()


async def init_db_schema():
    """Apply schema if tables don't exist."""
    exists = await state.pg.fetchval(
        "SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name='items')"
    )
    if exists:
        state.schema_applied = True
        logger.info("Schema already applied")
        return

    schema_path = os.path.join(
        os.path.dirname(__file__), "..", "schema", "001_initial.sql"
    )
    if os.path.exists(schema_path):
        with open(schema_path, "r") as f:
            sql = f.read()
        await state.pg.execute(sql)
        state.schema_applied = True
        logger.info("Schema applied successfully")
    else:
        logger.warning(f"Schema file not found at {schema_path}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup: connect to PostgreSQL and Redis
    retries = 0
    while retries < 30:
        try:
            state.pg = await asyncpg.create_pool(dsn=PG_DSN, min_size=2, max_size=10)
            logger.info("Connected to PostgreSQL")
            break
        except Exception as e:
            retries += 1
            logger.warning(f"PostgreSQL not ready (attempt {retries}/30): {e}")
            import asyncio

            await asyncio.sleep(2)

    if state.pg is None:
        logger.error("Could not connect to PostgreSQL after 30 attempts")
    else:
        try:
            await init_db_schema()
        except Exception as e:
            logger.error(f"Schema init failed: {e}")

    try:
        state.redis = aioredis.from_url(REDIS_URL, decode_responses=False)
        await state.redis.ping()
        logger.info("Connected to Redis")
    except Exception as e:
        logger.warning(f"Redis not available: {e}")
        state.redis = None

    state.ready = True

    # Start ML training loop
    import asyncio

    global _training_task
    _training_task = asyncio.create_task(_training_loop())
    logger.info(f"RecCore ready on port {PORT} (ML training loop started)")
    yield

    # Cancel training loop
    if _training_task:
        _training_task.cancel()

    # Shutdown
    if state.pg:
        await state.pg.close()
    if state.redis:
        await state.redis.aclose()
    logger.info("RecCore stopped")


app = FastAPI(title="RecCore", version="0.1.0", lifespan=lifespan)


# ═══════════════════════════════════════════════════════════
# BACKWARD-COMPATIBLE API (drop-in for old recommender)
# ═══════════════════════════════════════════════════════════


@app.get("/health")
async def health():
    total = 0
    tracks = 0
    if state.pg and state.schema_applied:
        try:
            total = (
                await state.pg.fetchval(
                    "SELECT value FROM system_stats WHERE key='total_interactions'"
                )
                or 0
            )
            tracks = await state.pg.fetchval("SELECT COUNT(*) FROM items") or 0
        except Exception:
            pass

    phase = "cold"
    if total >= SYSTEM_ACTIVE_THRESHOLD:
        phase = "mature"
    elif total >= SYSTEM_WARM_THRESHOLD:
        phase = "active"
    elif total >= SYSTEM_COLD_THRESHOLD:
        phase = "warm"

    return {
        "ok": True,
        "version": "reccore-0.1.0",
        "tracks": tracks,
        "events": total,
        "phase": phase,
        "dbConnected": state.pg is not None and state.schema_applied,
        "redisConnected": state.redis is not None,
    }


@app.post("/events/play")
async def events_play(request: Request):
    """Record a play event — backward-compatible with old recommender."""
    payload = await request.json()
    source = payload.get("source", {})
    location = payload.get("location")
    room_id = str(payload.get("roomId", "default"))
    is_autoplay = bool(payload.get("isAutoplay"))

    if not state.pg or not state.schema_applied:
        return {"ok": True, "note": "db not ready, event dropped"}

    try:
        item_id = await _ensure_item(source)
        user_id = await _ensure_user(location)

        await state.pg.execute(
            """
            INSERT INTO interactions
                (user_id, item_id, session_id, event, event_ts,
                 position_ms, completion_pct, computed_weight, context)
            VALUES ($1, $2, $3, 'play_start', NOW(), 0, 0, 0.0, $4::JSONB)
            """,
            user_id,
            item_id,
            uuid4(),
            json.dumps({"room": room_id, "autoplay": is_autoplay}),
        )

        await _update_item_play_count(item_id)
        return {"ok": True, "trackKey": str(item_id)[:24]}
    except Exception as e:
        logger.error(f"events/play failed: {e}")
        return {"ok": False, "error": str(e)}


@app.post("/events/skip")
async def events_skip(request: Request):
    """Record a skip event."""
    payload = await request.json()
    source = payload.get("source", {})
    location = payload.get("location")
    played_ms = max(0, int(payload.get("playedMs", 0)))
    duration_ms = int(payload.get("durationMs", 0) or 0)

    if not state.pg or not state.schema_applied:
        return {"ok": True, "note": "db not ready"}

    try:
        item_id = await _ensure_item(source)
        user_id = await _ensure_user(location)
        completion_pct = (played_ms / duration_ms * 100) if duration_ms > 0 else 0
        weight = compute_weight("skip", played_ms, completion_pct)

        await state.pg.execute(
            """
            INSERT INTO interactions
                (user_id, item_id, session_id, event, event_ts,
                 position_ms, completion_pct, computed_weight, context)
            VALUES ($1, $2, $3, 'skip', NOW(), $4, $5, $6, '{}'::JSONB)
            """,
            user_id,
            item_id,
            uuid4(),
            played_ms,
            completion_pct,
            weight,
        )
        return {"ok": True, "trackKey": str(item_id)[:24]}
    except Exception as e:
        logger.error(f"events/skip failed: {e}")
        return {"ok": False, "error": str(e)}


@app.post("/events/complete")
async def events_complete(request: Request):
    """Record a completion event."""
    payload = await request.json()
    source = payload.get("source", {})
    location = payload.get("location")
    played_ms = max(0, int(payload.get("playedMs", 0)))
    duration_ms = int(payload.get("durationMs", 0) or 0)

    if not state.pg or not state.schema_applied:
        return {"ok": True, "note": "db not ready"}

    try:
        item_id = await _ensure_item(source)
        user_id = await _ensure_user(location)
        completion_pct = (
            (played_ms / duration_ms * 100)
            if duration_ms > 0
            else min(100, played_ms / 1000)
        )
        weight = compute_weight("play_complete", played_ms, completion_pct)

        await state.pg.execute(
            """
            INSERT INTO interactions
                (user_id, item_id, session_id, event, event_ts,
                 position_ms, completion_pct, computed_weight, context)
            VALUES ($1, $2, $3, 'play_complete', NOW(), $4, $5, $6, '{}'::JSONB)
            """,
            user_id,
            item_id,
            uuid4(),
            played_ms,
            completion_pct,
            weight,
        )

        await _update_item_play_count(item_id)
        return {"ok": True, "trackKey": str(item_id)[:24]}
    except Exception as e:
        logger.error(f"events/complete failed: {e}")
        return {"ok": False, "error": str(e)}


@app.post("/recommend")
async def recommend_compat(request: Request):
    """
    Backward-compatible /recommend endpoint.

    Input format (same as old recommender):
      {seed: AudioSource, candidates: AudioSource[], provider?, limit?, location?}

    Returns:
      {recommendations: AudioSource[]}  (enriched with recommendation scores)

    Uses RecCore's scoring when DB is ready, falls back to heuristic otherwise.
    """
    payload = await request.json()
    seed_source = payload.get("seed", {})
    candidates = payload.get("candidates", [])
    provider = payload.get("provider")
    limit = max(1, min(100, int(payload.get("limit", 10))))
    location = payload.get("location")

    if not isinstance(candidates, list) or not candidates:
        return {"recommendations": []}

    # Ensure seed and all candidates exist in the DB
    seed_item_id = None
    candidate_map: dict[str, UUID] = {}

    if state.pg and state.schema_applied:
        try:
            seed_item_id = await _ensure_item(seed_source)
            for c in candidates:
                if isinstance(c, dict):
                    cid = await _ensure_item(c)
                    key = c.get("url") or c.get("externalId") or ""
                    candidate_map[key] = cid
        except Exception as e:
            logger.warning(f"DB insert during recommend failed: {e}")

    # Pre-compute seed embedding for ML similarity
    seed_emb = None
    if state.pg and state.schema_applied and seed_item_id:
        try:
            seed_row = await state.pg.fetchrow(
                "SELECT embedding, title, artist, duration_ms, tags FROM items WHERE item_id = $1",
                seed_item_id,
            )
            if seed_row and seed_row["embedding"]:
                seed_emb = np.array(json.loads(seed_row["embedding"]), dtype=np.float32)
            elif seed_row:
                seed_emb = compute_item_embedding(
                    seed_row["title"],
                    seed_row["artist"],
                    seed_row["duration_ms"],
                    seed_row["tags"],
                )
        except Exception:
            pass

    # Get user embedding for personalization
    user_emb = None
    if state.pg and state.schema_applied and location:
        try:
            user_id = await _ensure_user(location)
            user_emb = await compute_user_embedding(user_id)
        except Exception:
            pass

    # Score candidates
    scored: list[tuple[float, dict]] = []
    for c in candidates:
        if not isinstance(c, dict):
            continue
        if provider and c.get("provider") != provider:
            continue

        # Layer 1: Heuristic score (always works, no DB needed)
        heuristic = _heuristic_score(seed_source, c)

        # Layer 2: ML embedding similarity
        emb_score = 0.0
        user_score = 0.0
        if seed_emb is not None and state.pg and state.schema_applied:
            key = c.get("url") or c.get("externalId") or ""
            cid = candidate_map.get(key)
            if cid:
                try:
                    cand_row = await state.pg.fetchrow(
                        "SELECT embedding, title, artist, duration_ms, tags FROM items WHERE item_id = $1",
                        cid,
                    )
                    if cand_row:
                        if cand_row["embedding"]:
                            cand_emb = np.array(
                                json.loads(cand_row["embedding"]), dtype=np.float32
                            )
                        else:
                            cand_emb = compute_item_embedding(
                                cand_row["title"],
                                cand_row["artist"],
                                cand_row["duration_ms"],
                                cand_row["tags"],
                            )
                        # Seed-candidate cosine similarity
                        emb_score = max(0.0, cosine_similarity(seed_emb, cand_emb))
                        # User-candidate similarity (personalization)
                        if user_emb is not None:
                            user_score = max(0.0, cosine_similarity(user_emb, cand_emb))
                except Exception:
                    pass

        # Layer 3: DB-powered score (co-play, quality)
        db_score = 0.0
        confidence = 0.0
        if state.pg and state.schema_applied and seed_item_id:
            key = c.get("url") or c.get("externalId") or ""
            cid = candidate_map.get(key)
            if cid:
                db_score, confidence = await _db_score(seed_item_id, cid, location)

        # Blend all signals:
        # - heuristic: variant filter + artist/title matching (weight decreases with data)
        # - emb_score: ML content similarity from embeddings
        # - user_score: personalization from user preference embedding
        # - db_score: collaborative signals (co-play, skip rate)
        has_embeddings = seed_emb is not None and emb_score > 0
        has_user = user_emb is not None and user_score > 0

        if has_embeddings and has_user:
            # Full ML: heuristic 20%, embedding 30%, user 25%, db 25%
            total = (
                heuristic * 0.20
                + emb_score * 0.30
                + user_score * 0.25
                + db_score * 0.25
            )
        elif has_embeddings:
            # ML without user: heuristic 30%, embedding 40%, db 30%
            total = heuristic * 0.30 + emb_score * 0.40 + db_score * 0.30
        elif confidence > 0:
            # DB only: heuristic blended with db
            total = heuristic * (1 - confidence) + db_score * confidence
        else:
            # Heuristic only
            total = heuristic

        enriched = dict(c)
        enriched["recommendation"] = {
            "trackKey": str(candidate_map.get(c.get("url", ""), ""))[:24],
            "score": round(total, 6),
            "confidence": round(max(confidence, 0.5 if has_embeddings else 0.0), 6),
            "components": {
                "heuristic": round(heuristic, 6),
                "embedding": round(emb_score, 6),
                "userPref": round(user_score, 6),
                "dbScore": round(db_score, 6),
            },
        }
        scored.append((total, enriched))

    scored.sort(key=lambda x: x[0], reverse=True)
    return {"recommendations": [item for _, item in scored[:limit]]}


# ═══════════════════════════════════════════════════════════
# RECCORE NATIVE API
# ═══════════════════════════════════════════════════════════


@app.get("/reccore/stats")
async def reccore_stats():
    """System statistics and phase information."""
    if not state.pg or not state.schema_applied:
        return {"error": "Database not connected"}

    total_interactions = (
        await state.pg.fetchval(
            "SELECT value FROM system_stats WHERE key='total_interactions'"
        )
        or 0
    )
    total_items = await state.pg.fetchval("SELECT COUNT(*) FROM items") or 0
    total_users = await state.pg.fetchval("SELECT COUNT(*) FROM users") or 0

    # Recent activity
    recent_plays = (
        await state.pg.fetchval(
            "SELECT COUNT(*) FROM interactions WHERE event_ts > NOW() - INTERVAL '1 hour'"
        )
        or 0
    )

    # Top items
    top_items = await state.pg.fetch("""
        SELECT title, artist, global_play_count
        FROM items ORDER BY global_play_count DESC LIMIT 10
        """)

    # Phase
    if total_interactions >= SYSTEM_ACTIVE_THRESHOLD:
        phase = "mature"
        schedule = "hourly mini-batch"
    elif total_interactions >= SYSTEM_WARM_THRESHOLD:
        phase = "active"
        schedule = "nightly batch"
    elif total_interactions >= SYSTEM_COLD_THRESHOLD:
        phase = "warm"
        schedule = "weekly batch"
    else:
        phase = "cold"
        schedule = "no training (bootstrap only)"

    # ML stats
    items_with_emb = (
        await state.pg.fetchval(
            "SELECT COUNT(*) FROM items WHERE embedding IS NOT NULL"
        )
        or 0
    )
    users_with_emb = (
        await state.pg.fetchval(
            "SELECT COUNT(*) FROM user_profiles WHERE preference_embedding IS NOT NULL"
        )
        or 0
    )
    warm_users = (
        await state.pg.fetchval(
            "SELECT COUNT(*) FROM user_profiles WHERE cold_start_mode = FALSE"
        )
        or 0
    )

    return {
        "system": {
            "phase": phase,
            "retraining_schedule": schedule,
            "total_interactions": total_interactions,
            "total_items": total_items,
            "total_users": total_users,
            "plays_last_hour": recent_plays,
        },
        "ml": {
            "items_with_embeddings": items_with_emb,
            "embedding_coverage_pct": round(
                items_with_emb / max(1, total_items) * 100, 1
            ),
            "users_with_embeddings": users_with_emb,
            "warm_users": warm_users,
        },
        "thresholds": {
            "warm": SYSTEM_COLD_THRESHOLD,
            "active": SYSTEM_WARM_THRESHOLD,
            "mature": SYSTEM_ACTIVE_THRESHOLD,
        },
        "top_items": [
            {
                "title": r["title"],
                "artist": r["artist"],
                "plays": r["global_play_count"],
            }
            for r in top_items
        ],
    }


@app.get("/reccore/dashboard", response_class=HTMLResponse)
async def reccore_dashboard():
    """HTML dashboard for visualizing RecCore system state."""
    stats = {}
    top_items = []
    recent_interactions = []
    phase_info = {"phase": "cold", "total": 0, "items": 0, "users": 0}

    if state.pg and state.schema_applied:
        try:
            total = (
                await state.pg.fetchval(
                    "SELECT value FROM system_stats WHERE key='total_interactions'"
                )
                or 0
            )
            items = await state.pg.fetchval("SELECT COUNT(*) FROM items") or 0
            users = await state.pg.fetchval("SELECT COUNT(*) FROM users") or 0
            plays_1h = (
                await state.pg.fetchval(
                    "SELECT COUNT(*) FROM interactions WHERE event_ts > NOW() - INTERVAL '1 hour'"
                )
                or 0
            )
            items_emb = (
                await state.pg.fetchval(
                    "SELECT COUNT(*) FROM items WHERE embedding IS NOT NULL"
                )
                or 0
            )
            users_emb = (
                await state.pg.fetchval(
                    "SELECT COUNT(*) FROM user_profiles WHERE preference_embedding IS NOT NULL"
                )
                or 0
            )

            phase = "cold"
            if total >= SYSTEM_ACTIVE_THRESHOLD:
                phase = "mature"
            elif total >= SYSTEM_WARM_THRESHOLD:
                phase = "active"
            elif total >= SYSTEM_COLD_THRESHOLD:
                phase = "warm"

            phase_info = {
                "phase": phase,
                "total": total,
                "items": items,
                "users": users,
                "plays_1h": plays_1h,
                "items_emb": items_emb,
                "users_emb": users_emb,
            }

            top_items = await state.pg.fetch("""
                SELECT title, artist, global_play_count, global_skip_rate,
                       language, tags, created_at
                FROM items ORDER BY global_play_count DESC LIMIT 15
                """)

            recent_interactions = await state.pg.fetch("""
                SELECT ix.event, ix.computed_weight, ix.completion_pct, ix.event_ts,
                       i.title, i.artist
                FROM interactions ix
                JOIN items i ON i.item_id = ix.item_id
                ORDER BY ix.event_ts DESC LIMIT 20
                """)
        except Exception as e:
            logger.error(f"Dashboard query failed: {e}")

    # Build HTML
    items_html = ""
    for r in top_items:
        tags = ", ".join(r["tags"] or []) if r["tags"] else "—"
        items_html += f"""
        <tr>
            <td>{_esc(r['title'])}</td>
            <td>{_esc(r['artist'])}</td>
            <td>{r['global_play_count']}</td>
            <td>{r['global_skip_rate']:.1%}</td>
            <td>{_esc(r['language'] or '—')}</td>
            <td><span class="tags">{_esc(tags)}</span></td>
        </tr>"""

    events_html = ""
    for r in recent_interactions:
        cls = (
            "positive"
            if r["computed_weight"] > 0
            else "negative" if r["computed_weight"] < 0 else ""
        )
        events_html += f"""
        <tr class="{cls}">
            <td>{r['event_ts'].strftime('%H:%M:%S') if r['event_ts'] else '—'}</td>
            <td><span class="event-badge event-{r['event']}">{r['event']}</span></td>
            <td>{_esc(r['title'])}</td>
            <td>{_esc(r['artist'])}</td>
            <td>{r['computed_weight']:+.1f}</td>
            <td>{r['completion_pct']:.0f}%</td>
        </tr>"""

    p = phase_info
    progress_warm = (
        min(100, (p["total"] / SYSTEM_COLD_THRESHOLD * 100))
        if SYSTEM_COLD_THRESHOLD
        else 100
    )
    progress_active = (
        min(100, (p["total"] / SYSTEM_WARM_THRESHOLD * 100))
        if SYSTEM_WARM_THRESHOLD
        else 100
    )

    return f"""<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RecCore Dashboard</title>
<meta http-equiv="refresh" content="10">
<style>
*{{margin:0;padding:0;box-sizing:border-box}}
body{{font-family:system-ui,-apple-system,sans-serif;background:#0a0a0a;color:#e0e0e0;padding:24px}}
h1{{font-size:28px;font-weight:700;margin-bottom:4px;color:#fff}}
.subtitle{{color:#888;margin-bottom:32px;font-size:14px}}
.grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:16px;margin-bottom:32px}}
.card{{background:#161616;border:1px solid #2a2a2a;border-radius:12px;padding:20px}}
.card .label{{font-size:12px;color:#888;text-transform:uppercase;letter-spacing:0.5px}}
.card .value{{font-size:32px;font-weight:700;margin-top:4px;color:#fff}}
.card .value.phase{{color:#22c55e;font-size:24px;text-transform:uppercase}}
.section{{margin-bottom:32px}}
.section h2{{font-size:18px;font-weight:600;margin-bottom:12px;color:#fff}}
table{{width:100%;border-collapse:collapse;font-size:13px}}
th{{text-align:left;padding:8px 12px;border-bottom:2px solid #2a2a2a;color:#888;font-weight:500;font-size:11px;text-transform:uppercase}}
td{{padding:8px 12px;border-bottom:1px solid #1a1a1a}}
tr:hover{{background:#1a1a1a}}
tr.positive td{{background:rgba(34,197,94,0.05)}}
tr.negative td{{background:rgba(239,68,68,0.05)}}
.event-badge{{padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600}}
.event-play_start{{background:#22c55e20;color:#22c55e}}
.event-play_complete{{background:#3b82f620;color:#3b82f6}}
.event-skip{{background:#ef444420;color:#ef4444}}
.tags{{color:#888;font-size:11px}}
.progress-bar{{background:#2a2a2a;border-radius:6px;height:8px;margin-top:8px;overflow:hidden}}
.progress-fill{{height:100%;border-radius:6px;transition:width 0.3s}}
.fill-warm{{background:linear-gradient(90deg,#22c55e,#86efac)}}
.fill-active{{background:linear-gradient(90deg,#3b82f6,#93c5fd)}}
.db-status{{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}}
.db-status.ok{{background:#22c55e}}.db-status.err{{background:#ef4444}}
</style></head><body>
<h1>🎵 RecCore Dashboard</h1>
<p class="subtitle">
  <span class="db-status {'ok' if state.pg and state.schema_applied else 'err'}"></span>PostgreSQL
  &nbsp;&nbsp;
  <span class="db-status {'ok' if state.redis else 'err'}"></span>Redis
  &nbsp;&nbsp;|&nbsp;&nbsp;Auto-refreshes every 10s
</p>

<div class="grid">
  <div class="card">
    <div class="label">System Phase</div>
    <div class="value phase">{p['phase']}</div>
  </div>
  <div class="card">
    <div class="label">Total Interactions</div>
    <div class="value">{p['total']:,}</div>
  </div>
  <div class="card">
    <div class="label">Indexed Tracks</div>
    <div class="value">{p['items']:,}</div>
  </div>
  <div class="card">
    <div class="label">Users</div>
    <div class="value">{p['users']:,}</div>
  </div>
  <div class="card">
    <div class="label">Plays (last 1h)</div>
    <div class="value">{p.get('plays_1h', 0):,}</div>
  </div>
  <div class="card">
    <div class="label">Items Embedded (ML)</div>
    <div class="value">{p.get('items_emb', 0):,}</div>
  </div>
  <div class="card">
    <div class="label">Embedding Coverage</div>
    <div class="value phase">{p.get('items_emb', 0) * 100 // max(1, p.get('items', 1))}%</div>
  </div>
  <div class="card">
    <div class="label">Users with ML Prefs</div>
    <div class="value">{p.get('users_emb', 0):,}</div>
  </div>
</div>

<div class="section">
  <h2>Phase Progress</h2>
  <div class="card">
    <div class="label">→ Warm (weekly retrain) — {p['total']:,} / {SYSTEM_COLD_THRESHOLD:,}</div>
    <div class="progress-bar"><div class="progress-fill fill-warm" style="width:{progress_warm:.1f}%"></div></div>
    <br>
    <div class="label">→ Active (nightly retrain) — {p['total']:,} / {SYSTEM_WARM_THRESHOLD:,}</div>
    <div class="progress-bar"><div class="progress-fill fill-active" style="width:{progress_active:.1f}%"></div></div>
  </div>
</div>

<div class="section">
  <h2>Top Tracks</h2>
  <table>
    <thead><tr><th>Title</th><th>Artist</th><th>Plays</th><th>Skip Rate</th><th>Language</th><th>Tags</th></tr></thead>
    <tbody>{items_html if items_html else '<tr><td colspan="6" style="color:#555">No tracks indexed yet. Play some music!</td></tr>'}</tbody>
  </table>
</div>

<div class="section">
  <h2>Recent Interactions</h2>
  <table>
    <thead><tr><th>Time</th><th>Event</th><th>Title</th><th>Artist</th><th>Weight</th><th>Completion</th></tr></thead>
    <tbody>{events_html if events_html else '<tr><td colspan="6" style="color:#555">No interactions yet.</td></tr>'}</tbody>
  </table>
</div>

</body></html>"""


# ═══════════════════════════════════════════════════════════
# Internal helpers
# ═══════════════════════════════════════════════════════════


def _esc(s: str) -> str:
    """HTML-escape."""
    return (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _source_identity(source: dict) -> str:
    """Stable identity for dedup (same as old recommender)."""
    provider = source.get("provider", "")
    if provider == "youtube":
        return (
            source.get("externalId")
            or source.get("externalUrl")
            or source.get("url", "")
        )
    return source.get("url") or source.get("externalUrl") or ""


def _source_external_id(source: dict) -> str:
    return source.get("externalId") or source.get("externalUrl") or ""


async def _ensure_item(source: dict) -> UUID:
    """Upsert an item from AudioSource metadata. Returns item_id."""
    identity = _source_identity(source)
    external_id = _source_external_id(source) or identity
    provider = source.get("provider", "unknown")
    source_type = (
        "youtube"
        if provider == "youtube"
        else "upload" if "upload" in provider else "external"
    )
    title = source.get("title") or "Untitled"
    artist = source.get("artist") or ""
    duration_s = source.get("duration") or 0
    duration_ms = int(float(duration_s) * 1000) if duration_s else 1

    # Try to find existing
    row = await state.pg.fetchrow(
        "SELECT item_id FROM items WHERE external_id = $1 AND source = $2::source_type",
        external_id,
        source_type,
    )
    if row:
        return row["item_id"]

    # Insert new — compute embedding immediately
    item_id = uuid4()
    emb = compute_item_embedding(title, artist, max(1, duration_ms), [])
    await state.pg.execute(
        """
        INSERT INTO items (item_id, external_id, source, title, artist, duration_ms,
                          metadata, language, tags, embedding, embedding_version)
        VALUES ($1, $2, $3::source_type, $4, $5, $6, $7::JSONB, $8, $9, $10, 'v1')
        ON CONFLICT (external_id, source) DO UPDATE SET title = EXCLUDED.title
        RETURNING item_id
        """,
        item_id,
        external_id,
        source_type,
        title,
        artist,
        max(1, duration_ms),
        json.dumps({"thumbnail": source.get("thumbnail")}),
        None,
        [],
        json.dumps(emb.tolist()),
    )
    return item_id


async def _ensure_user(location: Any) -> UUID:
    """Get or create a user based on location (anonymous)."""
    geo = "unknown"
    device_hash = "anonymous"
    if isinstance(location, dict):
        country = location.get("countryCode", "")
        region = location.get("region", "")
        geo = f"{country}:{region}" if country else "unknown"
        device_hash = hashlib.sha256(
            f"{country}:{region}:{location.get('city', '')}".encode()
        ).hexdigest()[:32]

    row = await state.pg.fetchrow(
        "SELECT user_id FROM users WHERE device_hash = $1", device_hash
    )
    if row:
        await state.pg.execute(
            "UPDATE users SET last_active_at = NOW() WHERE user_id = $1", row["user_id"]
        )
        return row["user_id"]

    user_id = uuid4()
    await state.pg.execute(
        """
        INSERT INTO users (user_id, device_hash, geo_region)
        VALUES ($1, $2, $3)
        ON CONFLICT (device_hash) DO UPDATE SET last_active_at = NOW()
        RETURNING user_id
        """,
        user_id,
        device_hash,
        geo,
    )

    # Create user_profiles entry
    await state.pg.execute(
        """
        INSERT INTO user_profiles (user_id, cold_start_mode)
        VALUES ($1, TRUE)
        ON CONFLICT (user_id) DO NOTHING
        """,
        user_id,
    )
    return user_id


async def _update_item_play_count(item_id: UUID) -> None:
    await state.pg.execute(
        "UPDATE items SET global_play_count = global_play_count + 1 WHERE item_id = $1",
        item_id,
    )


VARIANT_WORDS = {
    "slowed",
    "reverb",
    "reverbed",
    "lofi",
    "remix",
    "remixed",
    "mashup",
    "8d",
    "16d",
    "bass",
    "boosted",
    "sped",
    "nightcore",
    "daycore",
    "acoustic",
    "unplugged",
    "instrumental",
    "cover",
    "reprise",
    "extended",
    "pitched",
    "lyrics",
    "lyric",
    "lyrical",
}

NOISE_WORDS = {
    "official",
    "video",
    "audio",
    "full",
    "song",
    "hd",
    "hq",
    "visualizer",
    "music",
    "feat",
    "ft",
}


def _strip_to_core(title: str) -> list[str]:
    """Strip variant/noise words to get the core song identity."""
    tokens = text_tokens(title)
    core = [t for t in tokens if t not in VARIANT_WORDS and t not in NOISE_WORDS]
    return core if core else tokens


def _is_same_song_variant(seed_title: str, cand_title: str) -> bool:
    """Detect if candidate is a variant (slowed/reverb/remix) of the seed."""
    seed_core = _strip_to_core(seed_title)
    cand_core = _strip_to_core(cand_title)
    if not seed_core or not cand_core:
        return False

    # Check if core words are nearly identical
    seed_set = set(seed_core)
    cand_set = set(cand_core)
    if not seed_set or not cand_set:
        return False

    overlap = len(seed_set & cand_set)
    ratio = overlap / min(len(seed_set), len(cand_set))

    # If cores overlap >70% — it's the same song in a different form
    return ratio >= 0.70


def _heuristic_score(seed: dict, candidate: dict) -> float:
    """
    Content similarity score for ranking YouTube suggestions.

    Key design: PENALIZE same-song variants (slowed, reverb, lyric videos).
    REWARD same-artist-different-song (genuine discovery).
    """
    seed_title = str(seed.get("title", ""))
    seed_artist = str(seed.get("artist", ""))
    cand_title = str(candidate.get("title", ""))
    cand_artist = str(candidate.get("artist", ""))

    # Heavy penalty for same-song variants (the core problem)
    if _is_same_song_variant(seed_title, cand_title):
        return 0.05  # Near-zero score — push to bottom

    artist_sim = token_similarity(seed_artist, cand_artist)
    title_sim = token_similarity(seed_title, cand_title)

    # Same artist + different song = ideal recommendation
    if artist_sim > 0.5 and title_sim < 0.4:
        score = 0.85 + artist_sim * 0.10  # High base score
    else:
        # Different artist — moderate score based on partial signals
        score = artist_sim * 0.40 + title_sim * 0.20

    # Duration similarity bonus (songs of similar length likely same genre)
    seed_dur = float(seed.get("duration", 0) or 0)
    cand_dur = float(candidate.get("duration", 0) or 0)
    if seed_dur > 0 and cand_dur > 0:
        dur_ratio = min(seed_dur, cand_dur) / max(seed_dur, cand_dur)
        score += dur_ratio * 0.10

    # Penalize very short (<60s) or very long (>600s) tracks
    if cand_dur > 0 and (cand_dur < 60 or cand_dur > 600):
        score *= 0.6

    return min(1.0, max(0.0, score))


async def _db_score(
    seed_id: UUID, candidate_id: UUID, location: Any
) -> tuple[float, float]:
    """
    Score a candidate using DB signals (transition history, popularity, quality).
    Returns (score, confidence).
    """
    try:
        # Get candidate stats
        item = await state.pg.fetchrow(
            "SELECT global_play_count, global_skip_rate FROM items WHERE item_id = $1",
            candidate_id,
        )
        if not item:
            return 0.0, 0.0

        plays = item["global_play_count"]
        skip_rate = item["global_skip_rate"]

        # Quality score: plays - penalized skips
        quality = math.log1p(plays) * (1 - skip_rate * 0.5)

        # Co-play: how often seed and candidate appear in same session
        coplay = (
            await state.pg.fetchval(
                """
            SELECT COUNT(DISTINCT ix1.session_id)
            FROM interactions ix1
            JOIN interactions ix2 ON ix1.session_id = ix2.session_id
            WHERE ix1.item_id = $1 AND ix2.item_id = $2
              AND ix1.event_ts > NOW() - INTERVAL '30 days'
            LIMIT 1
            """,
                seed_id,
                candidate_id,
            )
            or 0
        )

        coplay_signal = math.log1p(coplay) * 0.3

        # Confidence based on observation count
        total_obs = plays + coplay
        confidence = min(0.8, 1.0 - math.exp(-total_obs / 12.0))

        score = min(1.0, quality * 0.5 + coplay_signal * 0.5)
        return score, confidence

    except Exception as e:
        logger.warning(f"db_score failed: {e}")
        return 0.0, 0.0


# ─────────────────────────────────────────────────────────
# Run
# ─────────────────────────────────────────────────────────

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
