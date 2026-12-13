/**
 * Guest OS platform adapter facade.
 *
 * Selects `posix.mjs` on Linux/macOS (zero behavior change for all existing
 * Linux Cloud Computers) and `windows.mjs` on Windows (`win32`).
 */
import * as posix from './posix.mjs';
import * as windows from './windows.mjs';

export const isWindows = process.platform === 'win32';
export const platform = isWindows ? windows : posix;

export const {
  family,
  nodeBin,
  agentRoot,
  repoRoot,
  controlRoot,
  controlStateDir,
  filesIpcEndpoint,
  layersStateDir,
  layersLogDir,
  layersLockFile,
  layersHelperIpcEndpoint,
  defaultAgentHome,
  systemAgentsBin,
  gitBin,
  nullDevice,
  pathDelimiter,
  agentPath,
  defaultAgentTempDir,
  defaultCargoTargetDir,
  isElevated,
  assertElevated,
  applyUmask,
  isNamedPipe,
  currentBootIdSync,
  currentBootId,
  atomicRename,
  normalizePathForCompare,
  isPathInside,
  prepareIpcParent,
  cleanupIpcEndpoint,
  finalizeIpcEndpoint,
  probeIpcEndpoint,
  ensureControlState,
  ensureRepoDirectory,
  ensureLegacyRepoOwnership,
  shellHomeDir,
  ensureTaskIdentity,
  cleanupTaskIdentity,
  withControlLock,
  spawnTaskWorker,
  spawnLegacyWorker,
  spawnTaskShell,
  spawnFileHelper,
  runSharedGitHelper,
  signalTask,
  signalLegacyProcesses,
  killProcessGroup,
  terminateChild,
  gitSafetyArgs,
  gitConfigCoreLines,
  gitControlConfigLines,
  buildGitEnv,
  gitSpawnIdentity,
  chownIfElevated,
  buildWorkerEnv,
  buildLegacyWorkerEnv,
  buildShellEnv,
  defaultAllowedBinRoots,
  isExecutableFile,
  resolveAllowedBinary,
  prepareSpawnInvocation,
  assertUnprivilegedGitIdentity,
  setReadOnlyDirectory,
  ensureReadOnlyMetadataLock,
  desktopEnvFlags,
  tempRootDir,
  resolveRealGit,
  childIdentityForAgent,
} = platform;

export { posix, windows };
