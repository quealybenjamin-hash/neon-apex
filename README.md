# NEON APEX

Online race server for NEON APEX. The game client is a WebGL2 racing game.
The server uses Node.js and WebSockets, with in-memory rooms only.

## Deploy on Render

1. Open Render and choose **New +** then **Web Service**.
2. Connect this repository.
3. Set **Language** to `Node`.
4. Set **Root Directory** to `server`.
5. Set **Build Command** to `npm install`.
6. Set **Start Command** to `npm start`.
7. Choose the **Free** instance type.
8. Create the service and wait for the log line `NEON APEX online server 1.0.0`.
9. Open `https://YOUR-SERVICE.onrender.com/health`. It must return `{"ok":true,...}`.

The URL is then used in the game: `https://YOUR-SERVICE.onrender.com`.

## Local run

```bash
cd server
npm install
npm start
curl http://localhost:8787/health
```

Endpoints: `/health` for the wake check, `/ws` for rooms and races.
See `server/README.md` for the full protocol and limits.
