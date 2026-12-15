# Shared UI Instructions

- This directory owns reusable Cloud web UI. It is separate from the pinned
  upstream snapshot in `frontend/packages/desktop-ui/`.
- Do not import from `frontend/`, standalone desktop app source trees, `@/`, `next/*`, `electron`,
  `@tauri-apps/*`, `@supabase/*`, or `swr`.
- Prefer product-semantic component names such as `ExplorerTree`,
  `EditorHost`, and `FilePreview`.
- Keep app shell concerns out of this package. Cloud auth/routing and desktop
  native window behavior belong in their app directories.
- Do not copy changes into the snapshot. Run `npm run desktop-ui:check` from
  `frontend/` to verify that it still matches its provenance manifest.
