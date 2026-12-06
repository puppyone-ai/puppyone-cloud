# Regional TURN Relay Deployment (Step 3)

Direct WebRTC P2P UDP + STUN (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`)
works out of the box for ~85–90% of networks, with automatic fallback to accelerated RFB
(`ContinuousUpdates` + `Tight/JPEG`).

To also guarantee WebRTC H.264 through strict symmetric corporate NATs / UDP-blocked firewalls,
configure regional TURN relays with RFC 5389 HMAC-SHA1 ephemeral credentials:

## Option A — Cloudflare Realtime TURN (Recommended, 1 TB/month free global Anycast)
1. Create a TURN Token in Cloudflare Dashboard → Calls / Realtime → TURN.
2. Set on Railway `api` and `agent-worker`:
   - `CLOUD_SCREEN_TURN_URLS=turn:turn.cloudflare.com:3478?transport=udp,turns:turn.cloudflare.com:5349?transport=tcp`
   - `CLOUD_SCREEN_TURN_SECRET=<your-turn-secret>` (or per-region map in `CLOUD_SCREEN_TURN_REGIONAL_URLS`).

## Option B — Self-hosted Fly.io Regional `coturn` (one app per region to avoid Anycast split-brain)
With an org-scoped Fly CLI (`fly auth login`):

```sh
TURN_SECRET=$(openssl rand -hex 32)
for REGION in sin hkg nrt sjc; do
  APP="puppyone-turn-${REGION}"
  fly apps create "$APP" --org personal
  IPV4=$(fly ips allocate-v4 --app "$APP" --yes --json | jq -r '.Address')
  fly deploy --app "$APP" --config backend/deploy/turn/fly.toml \
    --region "$REGION" \
    --env "TURN_EXTERNAL_IP=${IPV4}" \
    --build-arg "REGION=${REGION}"
  fly secrets set --app "$APP" "TURN_SECRET=${TURN_SECRET}"
done
```

Then configure Railway `api` and `agent-worker`:
```sh
CLOUD_SCREEN_TURN_SECRET=<TURN_SECRET>
CLOUD_SCREEN_TURN_REGIONAL_URLS='{"sin":["turn:<SIN_IPV4>:3478?transport=udp","turn:<SIN_IPV4>:3478?transport=tcp"],"hkg":["turn:<HKG_IPV4>:3478?transport=udp","turn:<HKG_IPV4>:3478?transport=tcp"]}'
```
