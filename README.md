# Beatsync

Beatsync is a high-precision web audio player built for multi-device playback. The official app is [beatsync.gg](https://www.beatsync.gg/).

https://github.com/user-attachments/assets/2aa385a7-2a07-4ab5-80b1-fda553efc57b

## Features

- **Millisecond-accurate synchronization**: Abstracts [NTP-inspired](https://en.wikipedia.org/wiki/Network_Time_Protocol) time synchronization primitives to achieve a high degree of accuracy
- **Cross-platform**: Works on any device with a modern browser (Chrome recommended for best performance)
- **Spatial audio:** Allows controlling device volumes through a virtual listening source for interesting sonic effects
- **Polished interface**: Smooth loading states, status indicators, and all UI elements come built-in
- **Self-hostable**: Run your own instance with a few commands


> [!NOTE]
> Beatsync is in early development. Mobile support is working, but experimental. Please consider creating an issue or contributing with a PR if you run into problems!

## Quickstart

This project uses [Turborepo](https://turbo.build/repo).

Fill in the `.env` file in `apps/client` with the following:

```sh
NEXT_PUBLIC_API_URL=http://localhost:8080
NEXT_PUBLIC_WS_URL=ws://localhost:8080/ws
```

Run the following commands to start the server and client:

```sh
bun install          # installs once for all workspaces
bun dev              # starts both client (:3000) and server (:8080)
```

## Docker Self-Hosting

The Compose stack runs the Next.js client, Bun server, and a Caddy reverse proxy. Caddy exposes one HTTP port, so a native Cloudflare Tunnel can point at a single local service.

For local self-hosting without S3/R2, put library audio files under `D:\Media\Audio` on Windows. Uploaded room files are stored under `D:\Trash\beatsync` and removed when the room is cleaned up.

```powershell
Copy-Item deploy\self-host.env.example .env
docker compose up -d --build
```

Open `http://localhost:8373`. The server scans `LOCAL_AUDIO_DIR` at startup and streams matching audio files from disk on demand instead of caching the whole library in RAM. Create a room, then use **Load default tracks** inside the room to add the mounted audio library to the queue.

Useful environment overrides:

```sh
BEATSYNC_HOST_PORT=8373          # host port for the Caddy proxy
BEATSYNC_AUDIO_PATH=D:\Media\Audio
BEATSYNC_UPLOAD_PATH=D:\Trash\beatsync
LOCAL_AUDIO_DIR=/media/audio      # container path for mounted local audio
LOCAL_UPLOAD_DIR=/data/uploads    # container path for room uploads
PROVIDER_URL=                     # optional external music search/stream provider
DEMO=0                            # normal create/join rooms
DEMO_ADMIN_SECRET=beatsync        # demo admin URL if DEMO=1: /?admin=beatsync
```

For an R2/S3-backed deployment, keep `DEMO=0`, set `LOCAL_AUDIO_DIR=` if you do not want a local default library, set `LOCAL_UPLOAD_DIR=` if uploads should go to R2/S3 instead of local disk, and fill `S3_BUCKET_NAME`, `S3_PUBLIC_URL`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`. If you also run a compatible music provider, set `PROVIDER_URL`; otherwise search uses local library and current room uploads.

For sharing prebuilt images, use `deploy/compose.image.yaml` with `beatsync-client:latest` and `beatsync-server:latest` loaded locally.

| Directory         | Purpose                                                        |
| ----------------- | -------------------------------------------------------------- |
| `apps/server`     | Bun HTTP + WebSocket server                                    |
| `apps/client`     | Next.js frontend with Tailwind & Shadcn/ui                     |
| `packages/shared` | Type-safe schemas and functions shared between client & server |
