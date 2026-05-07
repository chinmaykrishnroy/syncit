# RecCore — ML Recommendation Engine for beatsync

Drop-in replacement for the legacy `services/recommender`.  
Same API contract on port 8090 — the beatsync server needs zero changes.

## Architecture

```
beatsync server ──POST /events/*───► RecCore (FastAPI:8090)
                 ──POST /recommend──►      │
                                           ├── PostgreSQL + pgvector (items, interactions, embeddings)
                                           ├── Redis (user embedding cache)
                                           └── Dashboard at /reccore/dashboard
```

## What's different from the old recommender

| Feature | Old recommender | RecCore |
|---------|----------------|---------|
| Storage | JSON file on disk | PostgreSQL + pgvector |
| Scoring | TF-IDF + hashing | Heuristic + DB signals (co-play, quality) |
| Embeddings | None | pgvector HNSW (128-dim, ready for ML) |
| User tracking | None | Per-user profiles, interaction history |
| Phase system | None | cold → warm → active → mature |
| Dashboard | None | Live HTML dashboard at /reccore/dashboard |
| ML training | None | Schema ready; trains when data accumulates |

## Running

### With Docker Compose (recommended)

From the beatsync root:

```bash
docker compose up -d
```

RecCore starts automatically with PostgreSQL and Redis.  
Dashboard: **http://localhost:8373/reccore/dashboard**

### Standalone (development)

```bash
cd services/reccore
pip install -r requirements.txt

# Start PostgreSQL and Redis locally, then:
RECCORE_PG_DSN=postgresql://reccore:reccore@localhost:5432/reccore \
RECCORE_REDIS_URL=redis://localhost:6379 \
python -m reccore.app
```

## API

### Backward-compatible (used by beatsync server)

- `GET  /health` — service health + phase info
- `POST /events/play` — record play event
- `POST /events/skip` — record skip event  
- `POST /events/complete` — record completion event
- `POST /recommend` — rank candidates by seed similarity

### RecCore native

- `GET /reccore/stats` — JSON system statistics
- `GET /reccore/dashboard` — live HTML dashboard

## How it works

1. **Events flow in** — beatsync server sends play/skip/complete events  
2. **Items are indexed** — each AudioSource is upserted into the `items` table  
3. **Interactions accumulate** — stored with computed weights (+1.5 replay → -1.5 dislike)  
4. **Scoring improves** — heuristic blend shifts toward DB signals as confidence grows  
5. **Phases unlock** — at 1K interactions: weekly ML retraining; at 50K: nightly; at 1M: hourly

## Phase progression

| Phase | Trigger | Behavior |
|-------|---------|----------|
| **Cold** | 0–1K interactions | Heuristic scoring only |
| **Warm** | 1K–50K | Weekly batch retrain (schema ready) |
| **Active** | 50K–1M | Nightly retrain + user embeddings |
| **Mature** | 1M+ | Hourly mini-batch updates |
