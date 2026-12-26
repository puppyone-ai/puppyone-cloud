<div align="center">
  <img src="assets/puppyone-cloud.svg" alt="puppyone Cloud logo" width="88" height="88" />

  <h1>puppyone Cloud</h1>

  <p><b>The cloud infrastructure behind <a href="https://github.com/puppyone-ai/puppyone">puppyone</a>.</b></p>
  <p>Hosts your projects as Git repositories, keeps them online, and controls which people and agents can reach them.</p>

  <p>
    <a href="https://www.puppyone.ai/download"><b>Get puppyone</b></a> ·
    <a href="#self-host"><b>Self-host</b></a> ·
    <a href="https://www.puppyone.ai/doc"><b>Docs</b></a> ·
    <a href="https://discord.gg/zwJ9Y3Uvpd"><b>Discord</b></a>
  </p>
</div>

[puppyone](https://github.com/puppyone-ai/puppyone) is the folder your agents live in. It runs on your computer and needs no account. Cloud is the optional part: put a folder on Cloud and you get a cloud project that stays online after you close your laptop, where your team and agents can work together.

Every cloud project is a real Git repository, so each change is recorded and can be rolled back. People and agents reach it through the web app, Git, MCP, the CLI or the REST API.

This repository contains that infrastructure: the API, the version engine and the database migrations. The [Web client](https://github.com/puppyone-ai/puppyone/tree/main/web) lives in PuppyOne.

| You want to | Go to |
| --- | --- |
| Use puppyone | [Download the app](https://www.puppyone.ai/download) |
| Use Cloud without running anything | [puppyone.ai](https://www.puppyone.ai) |
| Drive Cloud from a terminal | `npm install --global puppyone` |
| Run or change the infrastructure | You are in the right place |

## What it does

- **Stays on.** A cloud project stays available to your team and agents around the clock.
- **Speaks real Git.** Stock `git` clones, fetches and pushes. No plugin, no special client.
- **Keeps one history.** A push, a web edit and an API write all publish through the same engine, so you can review and roll back any of them.
- **Connects your agents.** Each MCP, Git or CLI connection has its own credential that you can pause or revoke.
- **Brings sources in.** GitHub, Gmail, Google Drive, Docs, Sheets, Calendar, Search Console and web pages.
- **Works for teams.** Organizations, Project roles, invitations and audit logs.
- **Runs agents in the cloud.** Hosted workspaces keep working when your laptop is closed. Early Access.

> Credentials are limited to one Project today. Limiting an agent to part of a Project is being rebuilt for the native version engine and is not available yet.

## How it works

```text
Web app ─┐
Git ─────┤
MCP ─────┼──> Access ──> Version Engine ──┬──> PostgreSQL   refs, audit
CLI ─────┤    who may      the only way   └──> S3           immutable Git objects
REST ────┘    do what      to publish
```

Git owns the version facts. puppyone owns the collaboration rules around them. PostgreSQL refs and immutable Git objects in S3 are the only record of what a Project contains, so no entry point can drift from the others. Read the [Version Engine architecture](https://github.com/puppyone-ai/puppy-docs/blob/main/puppyone/architecture-new/cloud/version-engine/README.md).

| Path | Contents |
| --- | --- |
| [`backend/`](backend) | Python 3.12 and FastAPI: API, version engine, workers, MCP service |
| [`puppyone/web`](https://github.com/puppyone-ai/puppyone/tree/main/web) | Next.js app built by Compose from a fixed upstream revision. Set `PUPPYONE_WEB_CONTEXT` to a local Web checkout for offline source builds. |
| [`supabase/`](supabase) | Schema and data migrations |
| [`docker/`](docker) | Self-hosted stack |
| [`e2e/`](e2e/README.md) | Tests that need several parts running together |

The CLI is developed separately and published to npm as [`puppyone`](https://www.npmjs.com/package/puppyone).

## Self-host

Use Docker Compose v2.24.4 or later, Python 3.10+ and OpenSSH `ssh-keygen`. Run these commands in a new checkout.

```bash
git clone https://github.com/puppyone-ai/puppyone-cloud.git
cd puppyone-cloud
python3 scripts/init_self_hosted.py
cd docker
docker compose build
docker compose up -d --wait
```

Open <http://localhost:3000> and sign up. The local stack confirms accounts automatically. The API listens on <http://localhost:9090>. Inspect startup with `docker compose ps -a` and `docker compose logs migrate storage-init api`. The Web build uses a pinned `puppyone/web` revision. To use a local checkout, export `PUPPYONE_WEB_CONTEXT` as the absolute path to its `web` directory before building.

The initializer creates `docker/.env` once with private credentials and production validation. Back it up securely with the database, object store and compute volumes. Preserve those credentials through upgrades. `docker compose down` keeps the volumes. Never add `--volumes` to a normal shutdown. The committed `.env.example` is a disposable development fixture with public secrets.

| Base installation | Behavior |
| --- | --- |
| Supabase components, Redis and MinIO | Migrations and storage initialization gate startup |
| Web, API and personal devices | Sign-in, organizations, project history, file I/O and device gateway. The owner authorizes each device |
| MCP and background workers | Upload, import and synchronization. External data sources still need their own credentials |
| Agent inference | Existing personal runtimes use their own providers. No billing, commercial inference or VM account required |
| Optional services | Enable the overlays below independently or together |

The base installation publishes ports on loopback only. Keep it private. For remote clients configure `PUBLIC_HOST` (hostname only), `PUBLIC_SCHEME=https` and the corresponding public ports, then rebuild Web. Terminate TLS on a reverse proxy, keep internal services private, forward WebSockets and restrict signup or configure verified email before allowing external users. The browser, API and Auth must share the hostname. The public deployment descriptor contains no keys.

```bash
curl -fsS http://localhost:9090/.well-known/puppyone -o "$HOME/puppyone-instance.json"
export PUPPYONE_DEPLOYMENT_FILE="$HOME/puppyone-instance.json"
```

Use your own trusted URL for remote installations. Check the descriptor before launching the Rust client or Computer CLI from this environment. Credentials are isolated per deployment. Unset the variable to use the packaged configuration.

### Optional services

* **Operator-funded inference**. Set `OPERATOR_AI_MODEL`, `OPERATOR_AI_URL` (an HTTPS OpenAI-compatible base URL) and `OPERATOR_AI_KEY` together in `docker/.env`. Recreate the API. Authenticated users share that provider account. Limit access and provider spend accordingly. The provider must return streaming usage. This mode keeps paid credits disabled.
* **Screen relay**. Set `TURN_PUBLIC_IP` to a reachable IPv4 address and include `-f compose.screen.yml` after `-f docker-compose.yml` in each Compose command. The relay publishes UDP and TCP 3478 and UDP 49160–49179. Forward these ports through the firewall and NAT. Verify a real frame between two devices separately from testing a TURN allocation.
* **Linux workbenches**. Use only for a trusted single tenant. The overlay starts a privileged outer container running a dedicated rootless Docker engine, with aggregate resource limits and no external network. Only the API, SSH gateway and agent worker share its private socket. The host Docker socket stays outside the stack. Workspaces provide files, Git and shell. This image has no graphical desktop, bundled native Host or Internet access. Suspension stops compute and retains volumes. In-memory processes are lost.

To enable workbenches, run from `docker/`. Set `WORKSPACE_IMAGE` in `.env` to the same tag if overriding the default. Retain all images referenced by existing workspaces.

```bash
export COMPOSE_FILE=docker-compose.yml:compose.compute.yml
docker compose build
docker build -f ../backend/agent-worker/Dockerfile.workspace -t puppyone-cloud-agent:workspace-v3 ../backend/agent-worker
docker compose up -d --wait compute-engine
docker save puppyone-cloud-agent:workspace-v3 | docker compose exec -T compute-engine docker load
docker compose up -d --wait
docker compose exec -T agent-worker python - < ../scripts/check_self_hosted_compute.py
```

Keep the same Compose file list for restarts and shutdown. To combine the two overlays append `:compose.screen.yml` to `COMPOSE_FILE` on Unix. On Windows use repeated `-f` flags. Never switch an active project to another compute engine by changing its default provider.

### Verification and upgrades

Run the following from the repository root on a trusted Docker host with the test ports free. Use Python 3.12, Node 22 and a Docker daemon that supports nested rootless containers. The optional test uses its own disposable project, runs the lifecycle check, verifies the authenticated workspace API and allocates both TURN transports.

```bash
(cd e2e && npm ci && npx playwright install chromium)
python3 scripts/test_self_hosted_install.py --variant custom --artifacts /tmp/puppy-install
python3 scripts/test_self_hosted_install.py --variant upgrade --upgrade-base "$PREVIOUS_COMMIT" --artifacts /tmp/puppy-upgrade
uv run --no-project --with aioice==0.15.1 --with httpx python scripts/test_self_hosted_profiles.py
```

Back up existing data and test upgrades first. PostgreSQL 15 volumes require an explicit upgrade to PostgreSQL 17. See [installation and upgrade validation](https://github.com/puppyone-ai/puppy-docs/blob/main/puppyone/architecture-new/cloud/operations.md).

## Contributing

Open an issue for larger changes. Pull requests target the `qubits` branch.

- [Cloud architecture & operations (`puppy-docs`)](https://github.com/puppyone-ai/puppy-docs/tree/main/puppyone/architecture-new/cloud)
- [Development and release flow](DEVELOPMENT.md)
- [Contributing guide](CONTRIBUTING.md)
- [Database release rules](https://github.com/puppyone-ai/puppy-docs/blob/main/puppyone/architecture-new/cloud/operations.md)
- [Security policy](SECURITY.md)

## License

Code is licensed under the [Apache License 2.0](LICENSE). See [`NOTICE`](NOTICE) for third-party components.

The puppyone name and logo are trademarks and are not licensed under Apache 2.0. If you redistribute a fork, use your own name and logo. The hosted service at [puppyone.ai](https://www.puppyone.ai) has its own Terms of Service.
