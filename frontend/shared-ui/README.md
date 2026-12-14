# PuppyOne Shared UI

This directory contains reusable UI maintained by the Cloud web app.

The web app also uses a separate, pinned Electron UI snapshot in
[`packages/desktop-ui`](../packages/desktop-ui/). Its nested README and AGENTS
files are upstream artifacts. Do not edit them or copy changes between the two
trees. Web adapters live outside the snapshot. To reproduce the snapshot, use
[the sync script](../packages/desktop-ui/scripts/sync-from-desktop.mjs) with the
commit in [PROVENANCE.json](../packages/desktop-ui/PROVENANCE.json) and the
tracked patches. From `frontend/`, run `npm run desktop-ui:check` to verify it.

## Boundaries

Shared UI may depend on React, browser-safe DOM APIs, and local files in this
directory. It must not depend on Next.js routing, Supabase, SWR, Electron,
Tauri, Node filesystem APIs, or app-specific source trees.

Routing, authentication and shell code stay outside `shared-ui/`.
