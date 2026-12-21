# CRT

PseudoTV-style virtual broadcast channels over Jellyfin, with a CRT-flavored UI.

- Sign in with any Jellyfin user. Content and channels respect that user's library access.
- Each Jellyfin library auto-becomes a channel (or edit `config/channels.json`).
- Wall-clock scheduled: joining channel 3 at 7:42pm drops you into whatever is "on".
- Four themes: `classic` (blue program guide), `monochrome`, `matrix`, `synthwave`.
- Works on any device: keyboard, mouse, touch, remote (arrow keys + Enter + number row).

## Local dev

```bash
npm install
JELLYFIN_URL=http://192.168.1.4:8096 npm start
# open http://localhost:1238
```

## Deploy (server at 192.168.1.4, port 1238)

```bash
# On the server
sudo mkdir -p /opt/crt && sudo chown $(whoami): /opt/crt
cd /opt/crt
# copy this repo in (rsync, git clone, scp — whichever)
docker compose up -d --build
# tails startup logs
docker logs -f crt
```

Port 1238 is bound to 127.0.0.1 so only nginx/cloudflared can reach it.

### DNS (Pi-hole v6)

Add `crt.lan → 192.168.1.4` to Pi-hole's dns.hosts. In this household:

```bash
# Read the current list (NOT JSON, it prints [a, b])
docker exec pihole pihole-FTL --config dns.hosts
# Set the new list (JSON). Replace ... with the existing entries.
docker exec pihole pihole-FTL --config dns.hosts '["192.168.1.4 crt.lan", ...]'
```

### nginx home-services

Add a server block to `/etc/nginx/sites-enabled/home-services`:

```nginx
server {
    listen 80;
    server_name crt.lan;
    client_max_body_size 32m;
    location / {
        proxy_pass         http://127.0.0.1:1238;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
        proxy_set_header   Connection        "";
        proxy_buffering    off;      # streaming
        proxy_read_timeout 1h;
    }
}
```

`sudo nginx -t && sudo systemctl reload nginx`.

### Cloudflare tunnel (crt.server4422.org)

Cloudflare dashboard → Networking → Tunnels → server4422 → Routes → Add route →
Published application: hostname `crt.server4422.org` → service
`http://localhost:1238` (or use nginx: `http://localhost/` with host header
`crt.lan` — simpler to keep the service URL direct).

### Indexes

Add a card to:
- `/var/www/html/index.html` on home.lan (make a `.bak-YYYYMMDD-HHMMSS` first)
- `/var/www/html/docs.html`
- `/var/www/server4422/index.html` + `docs.html`

## Configuration

`config/channels.json` (optional): edit to define specific channels. See
`config/channels.example.json`. Delete to regenerate from Jellyfin libraries.

Environment variables:
- `PORT` — default `1238`
- `JELLYFIN_URL` — default `http://192.168.1.4:8096`
- `CRT_CONFIG_DIR` — default `./config` (`/config` in Docker)
- `CRT_SECURE_COOKIE=1` — if served over HTTPS without a tunnel in front

## Keyboard remote

- Arrow keys — navigate
- Enter — OK / tune
- Backspace or Esc — Back
- `m` — Menu
- `+` / `-` — Channel up / down
- `0`–`9` — Jump to channel number (multi-digit within 900ms)
