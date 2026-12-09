# NEON APEX online server

Small Node.js server for NEON APEX online races. It uses only WebSockets and
in-memory state. There is no database and no paid service.

- Up to 4 players per room, with a short join code.
- The host starts the race.
- One synchronized countdown, then car positions relayed 20 times a second.
- Laps, finish order, players leaving and empty-room cleanup.
- `GET /health` returns JSON for the wake-up ping.

Endpoints:

| Path | Purpose |
| --- | --- |
| `/health` | Liveness check. The game calls this when the online menu opens. |
| `/ws` | WebSocket for rooms and race state. |
| `/` | Plain-text service note. |

## Run it locally

```bash
cd server
npm install
npm start
```

The server listens on `PORT` (default `8787`). Check it with:

```bash
curl http://localhost:8787/health
```

## Put it on Render (free plan)

1. Push this repository to GitHub. Keep the `server/` folder in the repo.
2. Sign in at [render.com](https://render.com) and open **Dashboard**.
3. Click **New +** and choose **Web Service**.
4. Connect the GitHub repository that holds NEON APEX.
5. Fill in the form:
   - **Name:** `neon-apex-online` (or any name you like).
   - **Root Directory:** `server`
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
6. Click **Create Web Service**. The first build takes about 1 to 2 minutes.
7. When the log says `NEON APEX online server 1.0.0 on port ...`, open
   `https://YOUR-SERVICE.onrender.com/health`. It must show `{"ok":true,...}`.
8. Copy the service URL, for example
   `https://neon-apex-online.onrender.com`.

Render sets `PORT` for you. Do not add it as an environment variable and do not
add a database.

### Free plan limits

- A free web service sleeps after about 15 minutes with no traffic.
- The first request after sleep can take 30 to 60 seconds. The game shows
  **Waking server** and retries until it answers.
- All rooms and races are lost when the service restarts. That is fine: rooms
  are temporary.
