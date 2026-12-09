/**
 * Environment every BYO agent CLI process gets inside a Personal Agent VM.
 *
 * Shared by the control actions (`status.mjs` resolveAgentEnv: install, sign-in,
 * status probes) and by `execd` (the processes the desktop drives for chat turns),
 * so both always launch the same CLI the same way.
 */

import { isWindows } from '../platform/index.mjs';

export function agentCliEnv(baseEnv = process.env) {
  return {
    // Nothing inside the VM may open a browser. Sign-in links reach the user's
    // own browser through the desktop; see `login.mjs` for the one exception,
    // where sign-in points BROWSER at a capture script instead.
    BROWSER: isWindows ? 'rem' : 'true',
    ...(isWindows ? {} : { DBUS_SESSION_BUS_ADDRESS: '' }),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: baseEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || '1',
    // Run exactly the catalog-pinned version. Without this, Copilot downloads
    // newer builds into its cache and switches to them on the next launch.
    COPILOT_AUTO_UPDATE: 'false',
  };
}
