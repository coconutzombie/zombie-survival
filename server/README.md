# Multiplayer relay: setting it up on the Pi

`server/relay.js` lets everyone on game.lan play in the same city. It uses only Node's own
modules, so there is nothing to `npm install`. Run it with the Pi's own Node 22:

    node server/relay.js

It listens on port 8094 (`PORT` changes that) on all addresses (`HOST` changes that). It saves
nothing and writes nothing to disk. It only logs to stdout (joins, leaves, host changes).

The game connects to `ws://<the page's host>/ws`. If that fails, for example on GitHub Pages or
before this is set up, the game waits up to 3 seconds and then plays alone like before. Nothing
breaks if the relay is down.

Pushes to `main` don't need anything new: the post-receive hook already checks out the whole repo
to `/home/game/site/repo`, and that includes `server/`.

## 1. systemd service (run as user `game`, like kidtrack/morning)

`/etc/systemd/system/zombie-relay.service`:

    [Unit]
    Description=Zombie Survival multiplayer relay (ws://game.lan/ws)
    After=network-online.target
    Wants=network-online.target

    [Service]
    User=game
    Group=game
    Environment=PORT=8094
    WorkingDirectory=/home/game/site/repo
    # --watch: every push to main restarts it (players connected at the time have to reload the page)
    ExecStart=/usr/bin/node --watch /home/game/site/repo/server/relay.js
    Restart=on-failure
    RestartSec=3
    NoNewPrivileges=true
    ProtectSystem=strict
    ProtectHome=read-only
    PrivateTmp=true
    PrivateDevices=true
    MemoryMax=128M

    [Install]
    WantedBy=multi-user.target

Then:

    sudo systemctl daemon-reload
    sudo systemctl enable --now zombie-relay
    journalctl -u zombie-relay -f        # should say "listening on 0.0.0.0:8094"

Check `which node`. If it's not `/usr/bin/node`, change `ExecStart` to match.

## 2. The `game` container's nginx: forward /ws to the relay

Add this inside the `server { ... }` block, above `location /`:

    location /ws {
        proxy_pass http://192.168.2.223:8094;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header Origin $http_origin;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }

Inside the container, `localhost` is the container itself, so this uses the Pi's LAN address.
The relay sends a ping every 15 seconds, so the connection is never idle for long. Reload with:

    docker exec game nginx -t && docker exec game nginx -s reload

## 3. Nginx Proxy Manager

For the game.lan proxy host, switch on **Websockets Support** and save.

## 4. Check it

    curl http://localhost:8094/           # "Zombie Survival relay: 0 playing"
    curl http://game.lan/ws               # the same text, through both proxies

Then open http://game.lan on two computers. On the start screen it should say
"🌐 Online! 2 players in this city", and each player sees the other with their name above their head.

## How it works (short version)

- The first player in is the **host**. Their browser moves the zombies, decides where loot appears and
  keeps score. It sends where every zombie is 10 times a second. Everyone sends where they are 12 times a second.
- The relay hands out player numbers and one random **seed** per room. Every browser builds the same city
  from that seed. When everyone leaves, the next player gets a brand new city.
- If the host leaves or hides their tab, the relay makes someone else host, and the game carries on.
- Limits: 8 players, 64 KB per message, 80 messages a second per player. Only pages from game.lan,
  localhost or private LAN addresses may connect (`ALLOW_ORIGINS=a,b` overrides that).
