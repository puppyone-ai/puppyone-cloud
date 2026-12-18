import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = p => fileURLToPath(new URL(p, import.meta.url));
const front = here('../');

/* Swap real modules for fakes however they are imported (aliases miss relative imports). */
const FAKES = {
  [front + 'lib/apiClient.ts']: here('./mocks/api.ts'),
  [front + 'contexts/SupabaseAuthProvider.tsx']: here('./mocks/auth.tsx'),
  [front + 'contexts/OrganizationContext.tsx']: here('./mocks/org.tsx'),
  [front + 'components/UserMenuPanel.tsx']: here('./mocks/empty.tsx'),
};
const fakes = {
  name: 'prototype-fakes',
  enforce: 'pre',
  async resolveId(source, importer) {
    if (!importer || importer.includes('/prototype-first-run/mocks/')) return null;
    const r = await this.resolve(source, importer, { skipSelf: true });
    return r && FAKES[r.id] ? FAKES[r.id] : null;
  },
};

// Real Web ADE components; only the account and the network are fake.
export default defineConfig({
  root: here('./'),
  publicDir: front + 'public',
  plugins: [fakes],
  resolve: {
    alias: [
      { find: '@/contexts/SupabaseAuthProvider', replacement: here('./mocks/auth.tsx') },
      { find: '@/contexts/OrganizationContext', replacement: here('./mocks/org.tsx') },
      { find: '@/lib/apiClient', replacement: here('./mocks/api.ts') },
      { find: '@/components/UserMenuPanel', replacement: here('./mocks/empty.tsx') },
      { find: 'next-themes', replacement: here('./mocks/theme.tsx') },
      { find: /^@\//, replacement: front },
      { find: /^@puppyone\/localization(\/.*)?$/, replacement: front + 'packages/desktop-ui/src/lib/localization$1' },
      { find: '@puppyone/shared-ui/markdown-presentation-preview', replacement: front + 'packages/desktop-ui/src/shared-ui/editor/markdown/MarkdownPresentationPreview.tsx' },
      { find: /^@puppyone\/shared-ui$/, replacement: front + 'packages/desktop-ui/src/shared-ui/index.ts' },
      { find: /^@puppyone\/cloud-core$/, replacement: front + 'packages/cloud-core/src/index.ts' },
    ],
  },
  define: {
    'process.env.NEXT_PUBLIC_API_URL': '""',
    'process.env.NEXT_PUBLIC_SUPABASE_URL': '"http://localhost"',
    'process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY': '"x"',
    'process.env.NEXT_PUBLIC_DEFAULT_WORKSPACE_VIEW': '"ade"',
    'process.env.NEXT_PUBLIC_DEV_MODE': '""',
    'import.meta.env.BASE_URL': '"/"',
  },
  oxc: { jsx: { runtime: 'automatic' } },
  server: { port: 5199, strictPort: true, fs: { allow: [front, here('../../../puppyone-cloud-qubits/frontend/node_modules')] } },
});
