# BeatSync Recommender

Standalone local recommendation service for BeatSync.

It exposes a small JSON API:

- `GET /health`
- `POST /events/play`
- `POST /events/skip`
- `POST /events/complete`
- `POST /recommend`

The model is stored as JSON in `RECOMMENDER_DATA_DIR`, so it can be mounted from Docker and reused by other apps later.
The current model combines:

- hashed track identities
- hashed metadata feature vectors
- online TF-IDF-style content similarity
- room-level transition learning
- selected-play, autoplay, completion, dwell-time, and skip feedback
- Bayesian quality scoring
- confidence scores from observation counts
- learned geographic priors from aggregate location buckets

It intentionally has no third-party Python dependencies yet, keeping the service portable for future integrations such as Jellyfin. It does not store raw IP addresses or hardcoded regional preference lists.
