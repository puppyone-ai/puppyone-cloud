/**
 * Build-time values the vendored Desktop UI reads through `import.meta.env`
 * (Vite names). next.config.ts and vitest.config.ts define them for the web.
 */
interface ImportMetaEnv {
  readonly BASE_URL: string;
  readonly DEV: boolean;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
