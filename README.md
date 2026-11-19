# Treasure Isle 3D

A 3D multiplayer treasure hunt. Sail a ship through a haunted storm to the island, jump ashore, and hunt for chests by torchlight.

**Modes:** Solo Hunt · Play vs Computer (with an optional computer partner) · Local Team Race (2–4 teams on one screen) · Online Multiplayer (rooms with invite links).

Node.js server (`server.js`, one dependency: `ws`) that serves the game (`index.html`) and relays online play over WebSockets. three.js is loaded from a CDN, so players need internet access.

## Run locally

```bash
npm install
npm start          # http://localhost:3000
```

The console also prints a "Same Wi-Fi/LAN" address for friends on your network.

## Controls

| | |
|---|---|
| Hunt | **W A S D** move · **Mouse** look · **Shift** sprint · **E** open chest · **H** hint (-50) |
| Sail (captain) | **W / S** sail & brake · **A / D** steer · **Shift** boost · **V** change view |
| Local team race | Team 1 `WASD`+`E` · Team 2 `Arrows`+`Enter` · Team 3 `IJKL`+`O` · Team 4 `TFGH`+`Y` |

## Put it on GitHub

```bash
git config user.name  "Your Name"
git config user.email "you@example.com"      # or your GitHub noreply address
git add .
git commit -m "Treasure Isle 3D"
git branch -M main
git remote add origin https://github.com/<you>/<repo>.git
git push -u origin main
```

## Deploy to a server

The server reads the `PORT` environment variable, listens on all interfaces, answers `GET /healthz`, and needs a platform that supports **WebSockets** and a **single running instance** (game rooms live in memory, so don't scale it to several instances).

### Option A: Render (easiest, free tier)
1. Push the repo to GitHub.
2. On https://render.com choose **New → Blueprint** (or **Web Service**) and select the repo. `render.yaml` already configures it: build `npm ci`, start `npm start`, health check `/healthz`.
3. Share the `https://<name>.onrender.com` link. In the lobby, the invite link uses that address automatically.

(Free instances sleep after inactivity, so the first visit can take ~30 s to wake up and running rooms are lost on restart.)

### Option B: Docker anywhere (Fly.io, Railway, a VPS…)
```bash
docker build -t treasure-isle .
docker run -d --restart unless-stopped -p 80:3000 --name treasure-isle treasure-isle
```

### Option C: A plain VPS with HTTPS (nginx + pm2)
```bash
npm ci --omit=dev
npm i -g pm2
pm2 start server.js --name treasure-isle && pm2 save && pm2 startup
```
nginx site (WebSocket upgrade is required):
```nginx
server {
  server_name game.example.com;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
  }
}
```
Then `sudo certbot --nginx -d game.example.com` for HTTPS. The game switches to `wss://` automatically on HTTPS.
