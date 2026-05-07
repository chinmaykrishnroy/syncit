# BeatSync Recommender

Standalone local recommendation service for BeatSync.

It exposes a small JSON API:

- `GET /health`
- `POST /events/play`
- `POST /recommend`

The model is stored as JSON in `RECOMMENDER_DATA_DIR`, so it can be mounted from Docker and reused by other apps later.
The current model combines:

- content similarity from title, artist, and provider metadata
- room-level transition learning
- selected-play and autoplay popularity
- recency
- basic region drift penalties

It intentionally has no third-party Python dependencies yet, keeping the service portable for future integrations such as Jellyfin.
