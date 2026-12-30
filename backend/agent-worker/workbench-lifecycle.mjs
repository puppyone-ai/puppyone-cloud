/** Workspace creation channel: Git, Tier 2 mounts and private Host enrollment. */
import { channel } from './protocol.mjs';
import { runtimeManifest } from './runtime-contract.mjs';
import { requireWorkspace } from './workbench-state.mjs';
import { initializeWorkbench } from './workbench-initialize.mjs';
import { gitRelay } from './git-relay.mjs';
import { withWorkbenchGitLock, sharedGitCommand } from './workbench-task.mjs';
import { applyUmask, isElevated } from './platform/index.mjs';

const [workbench, generation] = process.argv.slice(2);
if (process.argv.length !== 4 || !isElevated()) throw new Error('Invalid workspace lifecycle controller');
applyUmask(0o002);
const control = channel();
// Lifecycle exec does not inherit the supervisor's service environment.
const { combinedHostReady } = await import('./host-supervisor.mjs');
const single = await combinedHostReady();
const allowExport = !single && process.env.PUPPYONE_COMPUTER_ROLE !== 'combined';
async function exportsForHost() {
  if (!allowExport) throw new Error('Single computer does not support workspace exports');
  return import('./workbench-host-export.mjs');
}
let pending = Promise.resolve();
const WORKSPACE_GIT = new Set(['save', 'snapshot', 'push-snapshot', 'sync', 'sync-finish', 'sync-abort', 'publish']);

// Platform-owned Workspace Git. The relay exists only for this one command, so
// nothing a task or terminal starts can reach the Git service through it.
async function workspaceGit({ action, config, value }) {
  if (!WORKSPACE_GIT.has(action)) throw new Error('Unsupported workspace Git operation');
  await requireWorkspace({ workbench, generation });
  return withWorkbenchGitLock(async () => {
    const relay = await gitRelay(control.request, config.project_id, { authenticated: true });
    try { return await relay.run(() => sharedGitCommand(1000, action, config, value, relay)); }
    finally { relay.close(); }
  });
}
control.dispatch(frame => {
  if (frame.type !== 'control') throw new Error('Workspace lifecycle accepts control only');
  pending = pending.then(async () => {
    try {
      let result;
      if (frame.action === 'capabilities') {
        result = {
          workbench_lifecycle: 1, workspace_git: 2, host_export: allowExport ? 1 : 0,
          ...(single ? {combined_host: 1} : {}), runtime: runtimeManifest,
        };
      } else if (frame.action === 'ready') {
        await requireWorkspace({ workbench, generation });
        result = {};
      } else if (frame.action === 'initialize') {
        result = await initializeWorkbench({ workbench, generation }, frame.value, control.request);
      } else if (frame.action === 'workspace-git') {
        result = await workspaceGit(frame.value);
      } else if (frame.action === 'host-export-start') {
        await requireWorkspace({ workbench, generation });
        result = await (await exportsForHost()).startHostExport(frame.value || {});
      } else if (frame.action === 'host-export-grant') {
        await requireWorkspace({ workbench, generation });
        result = await (await exportsForHost()).grantHostExport(frame.value || {});
      } else if (frame.action === 'host-export-revoke') {
        await requireWorkspace({ workbench, generation });
        result = await (await exportsForHost()).revokeHostExport(frame.value || {});
      } else if (frame.action === 'host-export-client-key') {
        result = await (await exportsForHost()).ensureClientKey();
      } else if (frame.action === 'host-export-mount') {
        result = await (await exportsForHost()).mountHostExport({ ...(frame.value || {}), workbench, generation });
        const { markHostMounted } = await import('./host-supervisor.mjs');
        if (await markHostMounted()) result = {...result, host_bootstrap: 1};
      } else if (frame.action === 'host-enrollment') {
        await requireWorkspace({ workbench, generation });
        const { imageHostReady } = await import('./host-supervisor.mjs');
        if (!await imageHostReady()) throw new Error('This computer is not ready for Host enrollment');
        const { writeHostEnrollment } = await import('./layers/run.mjs');
        await writeHostEnrollment(frame.value);
        result = {};
      } else if (frame.action === 'host-export-unmount') {
        result = await (await exportsForHost()).unmountHostExport();
      } else {
        throw new Error('Unsupported workspace lifecycle operation');
      }
      control.send({ type: 'control_result', id: frame.id, result });
    } catch (error) {
      control.send({ type: 'control_result', id: frame.id, error: error.message });
    }
  });
});
process.stdin.on('end', () => { control.close(); pending.finally(() => process.exit(0)); });
