-- RecCore Schema for beatsync integration
-- PostgreSQL 16 + pgvector
-- Auto-applied on first startup by the RecCore service

-- Extensions (pgvector image has these pre-installed)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "vector";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- Enums
DO $$ BEGIN
    CREATE TYPE content_type AS ENUM ('song', 'podcast', 'ambient', 'mix');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE event_type AS ENUM (
        'play_start', 'play_complete', 'skip', 'replay',
        'share', 'download', 'dislike', 'seek'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE source_type AS ENUM ('youtube', 'upload', 'external', 'generated');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ═══════════════════════════════════════════════════════
-- Table 1: items
-- ═══════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS items (
    item_id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    external_id       TEXT NOT NULL,
    source            source_type NOT NULL DEFAULT 'youtube',
    content_kind      content_type NOT NULL DEFAULT 'song',
    title             TEXT NOT NULL,
    artist            TEXT NOT NULL DEFAULT '',
    album             TEXT,
    duration_ms       INTEGER NOT NULL DEFAULT 1 CHECK (duration_ms > 0),
    metadata          JSONB NOT NULL DEFAULT '{}',
    embedding         vector(128),
    metadata_embedding vector(128),
    bpm               REAL,
    energy            REAL CHECK (energy IS NULL OR energy BETWEEN 0 AND 1),
    valence           REAL CHECK (valence IS NULL OR valence BETWEEN 0 AND 1),
    danceability      REAL CHECK (danceability IS NULL OR danceability BETWEEN 0 AND 1),
    language          TEXT,
    tags              TEXT[] DEFAULT '{}',
    global_play_count BIGINT NOT NULL DEFAULT 0,
    global_skip_rate  REAL NOT NULL DEFAULT 0.0 CHECK (global_skip_rate BETWEEN 0 AND 1),
    embedding_version TEXT NOT NULL DEFAULT 'v1',
    indexed_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT items_external_source_unique UNIQUE (external_id, source)
);

CREATE INDEX IF NOT EXISTS idx_items_artist ON items (artist);
CREATE INDEX IF NOT EXISTS idx_items_language ON items (language);
CREATE INDEX IF NOT EXISTS idx_items_tags ON items USING GIN (tags);
CREATE INDEX IF NOT EXISTS idx_items_metadata ON items USING GIN (metadata jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_items_indexed_at ON items (indexed_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_global_play_count ON items (global_play_count DESC);
CREATE INDEX IF NOT EXISTS idx_items_title_trgm ON items USING GIN (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_items_artist_trgm ON items USING GIN (artist gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_items_external_id ON items (external_id);

-- ═══════════════════════════════════════════════════════
-- Table 2: users
-- ═══════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS users (
    user_id        UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    device_hash    TEXT NOT NULL UNIQUE,
    display_name   TEXT,
    geo_region     TEXT NOT NULL DEFAULT 'unknown',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_device_hash ON users (device_hash);
CREATE INDEX IF NOT EXISTS idx_users_geo_region ON users (geo_region);

-- ═══════════════════════════════════════════════════════
-- Table 3: interactions (non-partitioned for simplicity in Docker)
-- ═══════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS interactions (
    interaction_id  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id         UUID NOT NULL REFERENCES users(user_id),
    item_id         UUID NOT NULL REFERENCES items(item_id),
    session_id      UUID NOT NULL,
    event           event_type NOT NULL,
    event_ts        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    position_ms     INTEGER DEFAULT 0,
    completion_pct  REAL DEFAULT 0 CHECK (completion_pct IS NULL OR completion_pct BETWEEN 0 AND 100),
    computed_weight REAL NOT NULL DEFAULT 0.0,
    context         JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_interactions_user_id ON interactions (user_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_interactions_item_id ON interactions (item_id, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_interactions_session ON interactions (session_id);
CREATE INDEX IF NOT EXISTS idx_interactions_event ON interactions (event, event_ts DESC);
CREATE INDEX IF NOT EXISTS idx_interactions_user_item ON interactions (user_id, item_id, event_ts DESC);

-- ═══════════════════════════════════════════════════════
-- Table 4: user_profiles
-- ═══════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS user_profiles (
    user_id                       UUID PRIMARY KEY REFERENCES users(user_id),
    preference_embedding          vector(128),
    top_genres                    TEXT[] DEFAULT '{}',
    avg_bpm_preference            REAL,
    avg_energy_preference         REAL,
    avg_valence_preference        REAL,
    interaction_count             INTEGER NOT NULL DEFAULT 0,
    cold_start_mode               BOOLEAN NOT NULL DEFAULT TRUE,
    blacklisted_exploration_genres JSONB NOT NULL DEFAULT '{}',
    exploration_skip_streaks      JSONB NOT NULL DEFAULT '{}',
    last_session_end              TIMESTAMPTZ,
    updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_profiles_cold_start ON user_profiles (cold_start_mode) WHERE cold_start_mode = TRUE;

-- ═══════════════════════════════════════════════════════
-- Table 5: recommendation_logs
-- ═══════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS recommendation_logs (
    rec_id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id         UUID NOT NULL REFERENCES users(user_id),
    item_id         UUID NOT NULL REFERENCES items(item_id),
    rec_ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    rank_position   INTEGER NOT NULL DEFAULT 0 CHECK (rank_position >= 0),
    retrieval_score REAL,
    ranking_score   REAL,
    model_version   TEXT NOT NULL DEFAULT 'bootstrap',
    phase           TEXT NOT NULL DEFAULT 'bootstrap',
    was_played      BOOLEAN DEFAULT FALSE,
    was_skipped     BOOLEAN DEFAULT FALSE,
    skip_time_ms    INTEGER,
    completion_pct  REAL CHECK (completion_pct IS NULL OR completion_pct BETWEEN 0 AND 100)
);

CREATE INDEX IF NOT EXISTS idx_rec_logs_user ON recommendation_logs (user_id, rec_ts DESC);
CREATE INDEX IF NOT EXISTS idx_rec_logs_item ON recommendation_logs (item_id, rec_ts DESC);
CREATE INDEX IF NOT EXISTS idx_rec_logs_ts ON recommendation_logs (rec_ts DESC);

-- ═══════════════════════════════════════════════════════
-- Table 6: item_embeddings (mirror for SQL joins)
-- ═══════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS item_embeddings (
    item_id       UUID PRIMARY KEY REFERENCES items(item_id) ON DELETE CASCADE,
    embedding     vector(128) NOT NULL,
    model_version TEXT NOT NULL DEFAULT 'v1',
    computed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ═══════════════════════════════════════════════════════
-- System stats (global counters)
-- ═══════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS system_stats (
    key        TEXT PRIMARY KEY,
    value      BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO system_stats (key, value) VALUES ('total_interactions', 0)
ON CONFLICT (key) DO NOTHING;

-- ═══════════════════════════════════════════════════════
-- Phase transitions log
-- ═══════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS phase_transitions (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id    UUID REFERENCES users(user_id),
    from_phase TEXT NOT NULL,
    to_phase   TEXT NOT NULL,
    reason     TEXT NOT NULL,
    metadata   JSONB DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_phase_transitions_user ON phase_transitions (user_id, created_at DESC);

-- ═══════════════════════════════════════════════════════
-- Trigger: auto-increment total_interactions
-- ═══════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION increment_total_interactions()
RETURNS TRIGGER AS $$
BEGIN
    UPDATE system_stats SET value = value + 1, updated_at = NOW()
    WHERE key = 'total_interactions';

    -- Also increment user_profiles.interaction_count
    UPDATE user_profiles SET interaction_count = interaction_count + 1, updated_at = NOW()
    WHERE user_id = NEW.user_id;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_increment_interactions ON interactions;
CREATE TRIGGER trg_increment_interactions
    AFTER INSERT ON interactions
    FOR EACH ROW
    EXECUTE FUNCTION increment_total_interactions();

-- ═══════════════════════════════════════════════════════
-- Materialized view: geo_trending
-- ═══════════════════════════════════════════════════════

CREATE MATERIALIZED VIEW IF NOT EXISTS geo_trending AS
SELECT
    i.item_id,
    u.geo_region,
    COUNT(*) FILTER (WHERE ix.event IN ('play_start', 'play_complete', 'replay')) AS play_count,
    COUNT(*) FILTER (WHERE ix.event = 'skip' AND ix.completion_pct < 20) AS early_skip_count,
    (
        COUNT(*) FILTER (WHERE ix.event IN ('play_start', 'play_complete', 'replay'))
        - 1.5 * COUNT(*) FILTER (WHERE ix.event = 'skip' AND ix.completion_pct < 20)
    ) AS trend_score,
    MAX(ix.event_ts) AS last_interaction_at
FROM interactions ix
JOIN users u ON u.user_id = ix.user_id
JOIN items i ON i.item_id = ix.item_id
WHERE ix.event_ts > NOW() - INTERVAL '48 hours'
GROUP BY i.item_id, u.geo_region
HAVING (
    COUNT(*) FILTER (WHERE ix.event IN ('play_start', 'play_complete', 'replay'))
    - 1.5 * COUNT(*) FILTER (WHERE ix.event = 'skip' AND ix.completion_pct < 20)
) > 0
WITH NO DATA;

CREATE UNIQUE INDEX IF NOT EXISTS idx_geo_trending_pk ON geo_trending (item_id, geo_region);
CREATE INDEX IF NOT EXISTS idx_geo_trending_region_score ON geo_trending (geo_region, trend_score DESC);
