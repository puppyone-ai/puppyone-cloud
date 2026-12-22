import { inviteMember, type OrganizationInfo } from '@/lib/organizationsApi';
import { addProjectMember, createProject, updateProject, type ProjectInfo } from '@/lib/projectsApi';
import { formatHexColor } from '../computer/cloudAppearance';
import { adeT } from '../i18n';
import { resolveSpaceLivery } from '../livery/liveryEngine';
import type { AdeCreatingMachine, ComputerShape } from '../types';
import type { AdeLibraryStore } from './libraryStore';
import { isTeamOrg, matchesComputer } from './machineCatalog';
import type { AdeMachinePool } from './machinePool';

export interface MachineCreateInput {
  targetOrg: OrganizationInfo;
  name: string;
  shape: ComputerShape;
  color: number;
  ownerChoice: 'personal' | 'team';
  selectedMemberIds: readonly string[];
  invites: readonly string[];
}

interface CreationPorts {
  publishProject: (project: ProjectInfo) => void;
  notifyReady: (name: string) => void;
  onForegroundArrived?: (projectId: string) => boolean;
}

interface CreationSnapshot {
  newMachineOpen: boolean;
  creatingMachine: AdeCreatingMachine | null;
}

/** One operation per signed-in ADE runtime. Hiding the dialog does not stop it. */
export class MachineCreationController {
  private snapshot: CreationSnapshot = { newMachineOpen: false, creatingMachine: null };
  private listeners = new Set<() => void>();
  private disposed = false;
  private job: { input: MachineCreateInput; ports: CreationPorts } | null = null;
  private unconfirmed: { orgId: string; name: string; key: string } | null = null;

  constructor(
    private readonly library: AdeLibraryStore,
    private readonly pool: AdeMachinePool,
  ) {}

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  dispose() {
    this.disposed = true;
    this.job = null;
    this.listeners.clear();
  }

  private publish(patch: Partial<CreationSnapshot>) {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  setOpen = (newMachineOpen: boolean) => this.publish({ newMachineOpen });

  dismissError = () => {
    const creation = this.snapshot.creatingMachine;
    if (!creation?.error) return;
    this.job = null;
    // Only an unconfirmed create goes back to the form. Otherwise the project
    // already exists and submitting that same form would create a second one.
    this.publish({ creatingMachine: null, newMachineOpen: !creation.project });
  };

  start(input: MachineCreateInput, projects: readonly ProjectInfo[], ports: CreationPorts) {
    if (this.disposed || this.job) return;
    const { targetOrg, name, shape, color, ownerChoice, selectedMemberIds, invites } = input;
    const orgId = targetOrg.id;
    const previous = this.unconfirmed;
    const operationId = previous?.orgId === orgId && previous.name === name ? previous.key : crypto.randomUUID();
    this.unconfirmed = { orgId, name, key: operationId };
    this.job = { input, ports };
    void this.run({
      operationId, orgId, name, shape, color, ownerChoice,
      inviteCount: selectedMemberIds.length + invites.length,
      phase: 'creating', project: null, knownIds: new Set(projects.map(p => p.id)),
      startedAt: Date.now(), error: null,
    });
  }

  retry = () => {
    const creation = this.snapshot.creatingMachine;
    if (creation?.error && creation.retryable !== false) void this.run({ ...creation, error: null, startedAt: Date.now() });
  };

  /** Advance only after a step succeeds. The phase is the retry checkpoint. */
  private async run(creation: AdeCreatingMachine) {
    if (!this.job) return;
    const { input, ports } = this.job;
    this.publish({ creatingMachine: creation });
    try {
      if (creation.phase === 'creating') {
        const { name, orgId, shape, color, operationId } = creation;
        const project = await createProject({
          name, orgId, description: '', idempotencyKey: operationId,
          appearance: { version: 1, shape, color: formatHexColor(color) },
        });
        if (this.disposed) return;
        if (!matchesComputer(project, orgId)) throw new Error(adeT('nm.failed'));
        this.unconfirmed = null;
        creation = { ...creation, phase: 'configuring', project };
        this.publish({ creatingMachine: creation });
      }
      if (creation.phase === 'configuring') {
        const project = await this.configure(creation.project, input);
        if (this.disposed) return;
        creation = { ...creation, phase: 'starting', project };
        this.publish({ creatingMachine: creation });
      }
      const id = creation.project.id;
      const workbenchId = await this.pool.ensureWorkbench(id);
      if (this.disposed) return;
      if (!workbenchId) {
        const compute = this.pool.getComputeState(id);
        if (compute.status !== 'failed') throw new Error(adeT('run.wakeTimeout'));
        creation = { ...creation, retryable: compute.retryable };
        throw new Error(compute.message);
      }
    } catch (error) {
      if (this.disposed) return;
      if (creation.project) ports.publishProject(creation.project);
      const message = error instanceof Error && error.message ? error.message : adeT('nm.failed');
      this.publish({ creatingMachine: { ...creation, error: message } });
      return;
    }

    // Hand off the confirmed record even if a stale list arrived during boot.
    ports.publishProject(creation.project);
    const foreground = this.snapshot.newMachineOpen;
    this.job = null;
    this.publish({ creatingMachine: null, newMachineOpen: false });
    this.library.markArrivedMachine(creation.project.id);
    if (foreground) {
      if (ports.onForegroundArrived?.(creation.project.id) === false) {
        ports.notifyReady(creation.name);
        return;
      }
      this.library.createBlankCard(creation.project.id, null);
    } else {
      ports.notifyReady(creation.name);
    }
  }

  private async configure(project: ProjectInfo, input: MachineCreateInput): Promise<ProjectInfo> {
    const { targetOrg, name, shape, color, ownerChoice, selectedMemberIds, invites } = input;
    const { family, seed } = resolveSpaceLivery({ id: project.id });
    this.library.storeIdentity(project.id, { name, shape, color, banner: { kind: 'livery', family, seed } });
    const makePrivate = ownerChoice === 'personal' ? isTeamOrg(targetOrg) : selectedMemberIds.length > 0;
    const configured = makePrivate ? await updateProject(project.id, { visibility: 'private' }) : project;
    if (!matchesComputer(configured, targetOrg.id) || configured.id !== project.id) {
      throw new Error(adeT('nm.failed'));
    }
    if (ownerChoice === 'team' && !this.disposed) {
      await Promise.allSettled(selectedMemberIds.map(uid => addProjectMember(project.id, uid, 'editor')));
      if (!this.disposed) await Promise.allSettled(invites.map(email => inviteMember(targetOrg.id, email, 'member')));
    }
    return configured;
  }
}
