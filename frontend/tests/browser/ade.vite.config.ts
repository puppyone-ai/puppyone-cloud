import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const ports = fileURLToPath(new URL('./ade.ports.ts', import.meta.url));
export default defineConfig({
  root,
  define: { 'process.env.NEXT_PUBLIC_DEFAULT_WORKSPACE_VIEW': JSON.stringify('ade') },
  resolve: { alias: [
    { find: /^\.\.\/store\/adeRuntime$/, replacement: ports },
    { find: '@/lib/apiClient', replacement: ports },
    { find: '@', replacement: root },
  ] },
  oxc: { jsx: { runtime: 'automatic' } },
  server: { host: '127.0.0.1', port: 4182, strictPort: true },
});
