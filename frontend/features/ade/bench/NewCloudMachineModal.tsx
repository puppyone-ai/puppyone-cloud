'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Mail, Pencil, User, Users, X } from 'lucide-react';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import { addProjectMember, createProject, updateProject } from '@/lib/projectsApi';
import { formatHexColor } from '../computer/cloudAppearance';
import {
  getMembers,
  inviteMember,
  type OrgMember,
  type OrganizationInfo,
} from '@/lib/organizationsApi';
import { refreshProjects } from '@/lib/hooks/useData';
import {
  CLOUD_PICKER_SHAPES,
  COMPUTER_COLORS,
  COMPUTER_SHAPE_META,
  colorLabel,
  shapeLabel,
  computerMarkBodyHex,
  pickFreshCloudModel,
  uniqueDefaultComputerName,
} from '../computer/computerShapes';
import { ComputerMark } from '../computer/ComputerMark';
import { memberAvatarColor, memberAvatarInitial, resolveSpaceLivery } from '../livery/liveryEngine';
import { useAdeRuntime } from '../store/adeRuntime';
import type { AdeCreatingMachine, ComputerShape } from '../types';
import { useAdeI18n, adeT } from '../i18n';
import { isComposingKey } from '../keys';

type OwnerChoice = 'personal' | 'team';

const BOOT_STEPS = ['nm.stepMachine', 'nm.stepWorkspace', 'nm.stepConnecting'] as const;

function formatElapsedSeconds(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = String(s % 60).padStart(2, '0');
  return `${m}m ${rem}s`;
}

function parseInviteEmails(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map(part => part.trim().toLowerCase())
    .filter(part => part.length > 3 && part.includes('@') && part.includes('.'));
}

function isTeamOrg(org: OrganizationInfo | undefined): boolean {
  return Boolean(org && ((org.member_count ?? 1) > 1 || org.type === 'team'));
}

function formatBootSubtitle(ownerChoice: OwnerChoice, collaboratorCount: number): string {
  if (ownerChoice !== 'team') return adeT('nm.justForYou');
  if (collaboratorCount <= 0) return adeT('nm.sharedTeam');
  if (collaboratorCount === 1) return adeT('nm.sharedOne');
  return adeT('nm.sharedMany', { n: collaboratorCount });
}

function MachineAppearancePicker({
  shape,
  color,
  dark,
  onSelectShape,
  onSelectColor,
}: {
  shape: ComputerShape;
  color: number;
  dark: boolean;
  onSelectShape: (next: ComputerShape) => void;
  onSelectColor: (next: number) => void;
}) {
  return (
    <div className="ade-new-machine-appearance">
      <div className="ade-shape-grid">
        {CLOUD_PICKER_SHAPES.map(s => (
          <button
            key={s}
            type="button"
            className="ade-shape-tile"
            data-active={shape === s ? 'true' : 'false'}
            title={`${COMPUTER_SHAPE_META[s].realName} · ${COMPUTER_SHAPE_META[s].year}`}
            onClick={() => onSelectShape(s)}
          >
            <ComputerMark shape={s} color={color} size={21} dark={dark} />
          </button>
        ))}
      </div>
      <div className="ade-color-row">
        {COMPUTER_COLORS.map(swatch => (
          <button
            key={swatch.value}
            type="button"
            className="ade-color-swatch ade-color-swatch-sm"
            data-active={color === swatch.value ? 'true' : 'false'}
            title={colorLabel(swatch.value)}
            onClick={() => onSelectColor(swatch.value)}
          >
            <span
              className="ade-color-dot ade-color-dot-sm"
              style={{ backgroundColor: computerMarkBodyHex(swatch.value, dark) }}
            />
          </button>
        ))}
      </div>
    </div>
  );
}

function MachineTeamCollaborators({
  orgs,
  selectedOrgId,
  orgMembers,
  selectedMemberIds,
  inviteEmail,
  inviteList,
  onSelectOrg,
  onToggleMember,
  onInviteEmailChange,
  onAddInvite,
  onRemoveInvite,
}: {
  orgs: readonly OrganizationInfo[];
  selectedOrgId: string;
  orgMembers: readonly OrgMember[];
  selectedMemberIds: readonly string[];
  inviteEmail: string;
  inviteList: readonly string[];
  onSelectOrg: (orgId: string) => void;
  onToggleMember: (memberUserId: string) => void;
  onInviteEmailChange: (value: string) => void;
  onAddInvite: () => void;
  onRemoveInvite: (email: string) => void;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-collab-box">
      <div className="ade-collab-heading">{t('nm.shareTeammates')}</div>
      {orgs.length > 1 && (
        <select
          className="ade-collab-select"
          value={selectedOrgId}
          onChange={e => onSelectOrg(e.target.value)}
        >
          {orgs.map(org => (
            <option key={org.id} value={org.id}>
              {org.name}
            </option>
          ))}
        </select>
      )}
      {orgMembers.length > 0 && (
        <div className="ade-collab-member-list">
          <div className="ade-collab-sublabel">
            {t('nm.pickTeammates')}
          </div>
          <div className="ade-collab-chips">
            {orgMembers.map(member => {
              const selected = selectedMemberIds.includes(member.user_id);
              const label = member.display_name || member.email || t('nm.teammate');
              return (
                <button
                  key={member.user_id}
                  type="button"
                  className="ade-collab-member-chip"
                  data-selected={selected ? 'true' : 'false'}
                  onClick={() => onToggleMember(member.user_id)}
                >
                  <span
                    className="ade-collab-member-avatar"
                    style={{ backgroundColor: memberAvatarColor(member.user_id) }}
                  >
                    {memberAvatarInitial(member.display_name, member.email)}
                  </span>
                  <span>{label}</span>
                  {selected && <Check size={11} strokeWidth={2.1} />}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div className="ade-collab-input-row">
        <input
          type="text"
          className="ade-collab-email-input"
          placeholder={t('nm.invitePlaceholder')}
          value={inviteEmail}
          onChange={e => onInviteEmailChange(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !isComposingKey(e)) {
              e.preventDefault();
              onAddInvite();
            }
          }}
        />
        <button type="button" className="ade-btn ade-btn-secondary ade-collab-add-btn" onClick={onAddInvite}>
          {t('nm.add')}
        </button>
      </div>
      {inviteList.length > 0 && (
        <div className="ade-collab-chips">
          {inviteList.map(email => (
            <span key={email} className="ade-collab-chip">
              <Mail size={12} strokeWidth={1.7} style={{ color: 'var(--po-text-muted)', flexShrink: 0 }} />
              <span>{email}</span>
              <button
                type="button"
                aria-label={t('nm.removeEmail', { email })}
                onClick={() => onRemoveInvite(email)}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function MachineBootCard({
  creating,
  liveDetail,
  onRetry,
  onKeepWorking,
  onDismissError,
}: {
  creating: AdeCreatingMachine;
  liveDetail: string | null;
  onRetry: () => void;
  onKeepWorking: () => void;
  onDismissError: () => void;
}) {
  const { t } = useAdeI18n();
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (creating.error) return;
    const tick = () => setElapsedSec(Math.floor((Date.now() - creating.startedAt) / 1000));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [creating.error, creating.startedAt]);

  const effectiveDetail = liveDetail || creating.detail;

  return (
    <div className="ade-boot-card">
      <div className="ade-boot-steps">
        {BOOT_STEPS.map((step, idx) => {
          const label = t(step);
          const done = idx < creating.step;
          const active = idx === creating.step && !creating.error;
          let stepState: 'done' | 'active' | 'waiting' = 'waiting';
          if (done) stepState = 'done';
          else if (active) stepState = 'active';
          return (
            <div key={label} className="ade-boot-step" data-state={stepState}>
              <div className="ade-boot-step-row">
                <span className="ade-boot-step-icon">
                  {done && <Check size={14} strokeWidth={1.7} style={{ color: 'var(--po-text)' }} />}
                  {active && <AdeSpinner size={12} ariaLabel={label} />}
                  {!done && !active && <span className="ade-boot-dot" />}
                </span>
                <span className="ade-boot-step-label">{label}</span>
                {active && (
                  <span className="ade-boot-step-elapsed">{formatElapsedSeconds(elapsedSec)}</span>
                )}
              </div>
              {active && effectiveDetail && (
                <div className="ade-boot-step-detail">{effectiveDetail}</div>
              )}
            </div>
          );
        })}
      </div>
      {creating.error && <div className="ade-boot-error">{creating.error}</div>}
      <div className="ade-new-machine-footer ade-boot-footer">
        <span className="ade-boot-note">
          {creating.error ? '' : `${creating.name} will keep starting in the background`}
        </span>
        <div className="ade-boot-footer-actions">
          {creating.error ? (
            <>
              <button type="button" className="ade-btn ade-btn-secondary" onClick={onDismissError}>
                {t('nm.back')}
              </button>
              <button type="button" className="ade-btn ade-btn-primary" onClick={onRetry}>
                {t('retry')}
              </button>
            </>
          ) : (
            <button type="button" className="ade-btn ade-btn-secondary" onClick={onKeepWorking}>
              {t('nm.keepWorking')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function MachineHeroSlot({
  shape,
  color,
  name,
  subtitle,
  bootSubtitle,
  dark,
  booting,
  appearanceOpen,
  onToggleAppearance,
  onNameChange,
}: {
  shape: ComputerShape;
  color: number;
  name: string;
  subtitle: string;
  bootSubtitle: string;
  dark: boolean;
  booting: boolean;
  appearanceOpen: boolean;
  onToggleAppearance: () => void;
  onNameChange: (value: string) => void;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-new-machine-hero">
      <div className="ade-new-machine-hero-slot">
        <button
          type="button"
          className="ade-hero-logo-btn"
          disabled={booting}
          aria-label={t('nm.toggleLook')}
          onClick={onToggleAppearance}
        >
          <span key={shape} className="ade-hero-swap">
            <ComputerMark shape={shape} color={color} size={72} dark={dark} busy={booting} />
          </span>
        </button>
        {!booting && (
          <button
            type="button"
            className="ade-hero-edit-badge"
            data-open={appearanceOpen ? 'true' : 'false'}
            aria-label={t('nm.customizeLook')}
            onClick={onToggleAppearance}
          >
            {appearanceOpen ? <Check size={12} strokeWidth={2} /> : <Pencil size={12} strokeWidth={1.9} />}
          </button>
        )}
      </div>
      {booting ? (
        <>
          <div className="ade-boot-heading">Turning on {name.trim()}</div>
          <div className="ade-new-machine-subtitle">{bootSubtitle}</div>
        </>
      ) : (
        <>
          <input
            type="text"
            className="ade-new-machine-name-input"
            value={name}
            onChange={e => onNameChange(e.target.value)}
          />
          <div className="ade-new-machine-subtitle">{subtitle}</div>
        </>
      )}
    </div>
  );
}

function MachineOwnerOptions({
  ownerChoice,
  onChange,
}: {
  ownerChoice: OwnerChoice;
  onChange: (choice: OwnerChoice) => void;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-owner-section">
      <div className="ade-owner-heading">{t('nm.for')}</div>
      <div className="ade-owner-options">
        <button
          type="button"
          className="ade-owner-card"
          data-selected={ownerChoice === 'personal' ? 'true' : 'false'}
          onClick={() => onChange('personal')}
        >
          <span className="ade-owner-icon"><User size={16} strokeWidth={1.7} /></span>
          <span className="ade-owner-copy">
            <span className="ade-owner-title">{t('nm.justMe')}</span>
            <span className="ade-owner-detail">{t('nm.justMeDetail')}</span>
          </span>
          <span className="ade-owner-radio" data-selected={ownerChoice === 'personal' ? 'true' : 'false'} />
        </button>

        <button
          type="button"
          className="ade-owner-card"
          data-selected={ownerChoice === 'team' ? 'true' : 'false'}
          onClick={() => onChange('team')}
        >
          <span className="ade-owner-icon"><Users size={16} strokeWidth={1.7} /></span>
          <span className="ade-owner-copy">
            <span className="ade-owner-title">{t('nm.team')}</span>
            <span className="ade-owner-detail">{t('nm.teamDetail')}</span>
          </span>
          <span className="ade-owner-radio" data-selected={ownerChoice === 'team' ? 'true' : 'false'} />
        </button>
      </div>
    </div>
  );
}

async function executeCloudMachineCreate(params: {
  targetOrg: OrganizationInfo;
  trimmedName: string;
  shape: ComputerShape;
  color: number;
  ownerChoice: OwnerChoice;
  selectedMemberIds: readonly string[];
  allInvites: readonly string[];
  idempotencyKey: string;
  onIdempotencyConsumed: () => void;
  isModalOpen: () => boolean;
  runtime: ReturnType<typeof useAdeRuntime>;
}): Promise<void> {
  const {
    targetOrg,
    trimmedName,
    shape,
    color,
    ownerChoice,
    selectedMemberIds,
    allInvites,
    idempotencyKey,
    onIdempotencyConsumed,
    isModalOpen,
    runtime,
  } = params;
  const { library, pool, refreshMachines, setCreatingMachine, setNewMachineOpen, pushNotice } =
    runtime;
  const totalCollabs = selectedMemberIds.length + allInvites.length;
  setCreatingMachine({
    projectId: null,
    orgId: targetOrg.id,
    name: trimmedName,
    shape,
    color,
    ownerChoice,
    inviteCount: totalCollabs,
    step: 0,
    detail: adeT('nm.creating'),
    startedAt: Date.now(),
    error: null,
    minimized: false,
  });

  try {
    const created = await createProject({
      name: trimmedName,
      description: '',
      orgId: targetOrg.id,
      idempotencyKey,
      // Saved with the machine so the desktop draws it the same.
      appearance: { version: 1, shape, color: formatHexColor(color) },
    });
    onIdempotencyConsumed();
    const livery = resolveSpaceLivery({ id: created.id });
    library.storeIdentity(created.id, {
      name: trimmedName,
      shape,
      color,
      banner: { kind: 'livery', family: livery.family, seed: livery.seed },
    });

    setCreatingMachine(prev =>
      prev
        ? {
            ...prev,
            projectId: created.id,
            step: 1,
            detail: totalCollabs > 0 ? adeT('nm.configuringTeam') : adeT('nm.settingUp'),
          }
        : null,
    );

    if (ownerChoice === 'personal' && isTeamOrg(targetOrg)) {
      await updateProject(created.id, { visibility: 'private' }).catch(() => {});
    } else if (ownerChoice === 'team') {
      if (selectedMemberIds.length > 0) {
        await updateProject(created.id, { visibility: 'private' }).catch(() => {});
        await Promise.allSettled(
          selectedMemberIds.map(uid => addProjectMember(created.id, uid, 'editor')),
        );
      }
      if (allInvites.length > 0) {
        await Promise.allSettled(allInvites.map(email => inviteMember(targetOrg.id, email, 'member')));
      }
    }

    await refreshProjects(targetOrg.id);
    await refreshMachines();
    setCreatingMachine(prev =>
      prev ? { ...prev, step: 2, detail: adeT('nm.startingSandbox') } : null,
    );

    const workbenchId = await pool.ensureWorkbench(created.id);
    if (!workbenchId) {
      const compute = pool.getComputeState(created.id);
      const msg =
        compute.status === 'failed' ? compute.message : 'Cloud Computer created but failed to wake.';
      setCreatingMachine(prev => (prev ? { ...prev, error: msg } : null));
      return;
    }

    library.markArrivedMachine(created.id);
    if (isModalOpen()) {
      library.createBlankCard(created.id, null);
      setNewMachineOpen(false);
    } else {
      pushNotice(adeT('nm.ready', { name: trimmedName }), 'success');
    }
    setCreatingMachine(null);
  } catch (error) {
    setCreatingMachine(prev =>
      prev
        ? {
            ...prev,
            error: error instanceof Error ? error.message : adeT('nm.failed'),
          }
        : null,
    );
  }
}

function useNewMachineForm(runtime: ReturnType<typeof useAdeRuntime>) {
  const { newMachineOpen, creatingMachine, orgs, currentOrg, machines, libraryState, userId } = runtime;
  const existingNames = useMemo(() => machines.map(m => m.name), [machines]);
  const personalOrg = useMemo(
    () => orgs.find(o => !isTeamOrg(o)) ?? currentOrg ?? orgs[0] ?? null,
    [currentOrg, orgs],
  );
  const teamOrgs = useMemo(() => {
    const teams = orgs.filter(o => isTeamOrg(o));
    return teams.length > 0 ? teams : orgs;
  }, [orgs]);

  const [shape, setShape] = useState<ComputerShape>('imacg3');
  const [color, setColor] = useState<number>(COMPUTER_COLORS[1].value);
  const [name, setName] = useState(() => uniqueDefaultComputerName('imacg3', existingNames));
  const [nameEdited, setNameEdited] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [ownerChoice, setOwnerChoice] = useState<OwnerChoice>('personal');
  const [selectedOrgId, setSelectedOrgId] = useState<string>(teamOrgs[0]?.id ?? currentOrg?.id ?? '');
  const [orgMembers, setOrgMembers] = useState<OrgMember[]>([]);
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteList, setInviteList] = useState<string[]>([]);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (newMachineOpen && !wasOpenRef.current && !creatingMachine) {
      const fresh = pickFreshCloudModel(Object.values(libraryState.identities));
      setShape(fresh.shape);
      setColor(fresh.color);
      setName(uniqueDefaultComputerName(fresh.shape, existingNames));
      setNameEdited(false);
      setAppearanceOpen(false);
      setInviteEmail('');
      setInviteList([]);
      setSelectedMemberIds([]);
      setSelectedOrgId(teamOrgs[0]?.id ?? currentOrg?.id ?? orgs[0]?.id ?? '');
    }
    wasOpenRef.current = newMachineOpen;
  }, [creatingMachine, currentOrg?.id, existingNames, libraryState.identities, newMachineOpen, orgs, teamOrgs]);

  const effectiveTeamOrgId = selectedOrgId || teamOrgs[0]?.id || currentOrg?.id || orgs[0]?.id || '';

  useEffect(() => {
    if (!newMachineOpen || ownerChoice !== 'team' || !effectiveTeamOrgId) return;
    let cancelled = false;
    void getMembers(effectiveTeamOrgId)
      .then(list => {
        if (!cancelled) setOrgMembers(list.filter(m => m.user_id !== userId));
      })
      .catch(() => {
        if (!cancelled) setOrgMembers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveTeamOrgId, newMachineOpen, ownerChoice, userId]);

  const targetOrg =
    ownerChoice === 'team'
      ? orgs.find(o => o.id === effectiveTeamOrgId) ?? teamOrgs[0] ?? personalOrg
      : personalOrg;

  return {
    existingNames,
    teamOrgs,
    targetOrg,
    effectiveTeamOrgId,
    shape,
    setShape,
    color,
    setColor,
    name,
    setName,
    nameEdited,
    setNameEdited,
    appearanceOpen,
    setAppearanceOpen,
    ownerChoice,
    setOwnerChoice,
    setSelectedOrgId,
    orgMembers,
    selectedMemberIds,
    setSelectedMemberIds,
    inviteEmail,
    setInviteEmail,
    inviteList,
    setInviteList,
  };
}

function NewMachineFormBody({
  form,
  dark,
  metaLabel,
  onClose,
  onCreate,
}: {
  form: ReturnType<typeof useNewMachineForm>;
  dark: boolean;
  metaLabel: string;
  onClose: () => void;
  onCreate: () => void;
}) {
  const { t } = useAdeI18n();
  const trimmedName = form.name.trim();
  return (
    <>
      {form.appearanceOpen && (
        <MachineAppearancePicker
          shape={form.shape}
          color={form.color}
          dark={dark}
          onSelectShape={next => {
            form.setShape(next);
            if (!form.nameEdited) form.setName(uniqueDefaultComputerName(next, form.existingNames));
          }}
          onSelectColor={form.setColor}
        />
      )}

      <div className="ade-new-machine-divider" />
      <MachineOwnerOptions ownerChoice={form.ownerChoice} onChange={form.setOwnerChoice} />

      {form.ownerChoice === 'team' && (
        <MachineTeamCollaborators
          orgs={form.teamOrgs}
          selectedOrgId={form.effectiveTeamOrgId}
          orgMembers={form.orgMembers}
          selectedMemberIds={form.selectedMemberIds}
          inviteEmail={form.inviteEmail}
          inviteList={form.inviteList}
          onSelectOrg={form.setSelectedOrgId}
          onToggleMember={uid =>
            form.setSelectedMemberIds(prev =>
              prev.includes(uid) ? prev.filter(id => id !== uid) : [...prev, uid],
            )
          }
          onInviteEmailChange={form.setInviteEmail}
          onAddInvite={() => {
            const parsed = parseInviteEmails(form.inviteEmail);
            if (parsed.length === 0) return;
            form.setInviteList(prev => [...new Set([...prev, ...parsed])]);
            form.setInviteEmail('');
          }}
          onRemoveInvite={email => form.setInviteList(prev => prev.filter(e => e !== email))}
        />
      )}

      <div className="ade-new-machine-footer">
        <button type="button" className="ade-btn ade-btn-secondary" onClick={onClose}>
          {t('cancel')}
        </button>
        <button
          type="button"
          className="ade-btn ade-btn-primary"
          disabled={!form.targetOrg || !trimmedName}
          onClick={onCreate}
        >
          {t('nm.turnOn', { computer: trimmedName || metaLabel })}
        </button>
      </div>
    </>
  );
}

/** Exact port of Rust `app/agent_bench/new_machine/view.rs` (432px modal, 72px hero mark). */
export function NewCloudMachineModal() {
  const { t } = useAdeI18n();
  const runtime = useAdeRuntime();
  const { newMachineOpen, setNewMachineOpen, creatingMachine, setCreatingMachine, poolState, dark } = runtime;
  const form = useNewMachineForm(runtime);
  const idempotencyRef = useRef<{ sig: string; key: string } | null>(null);
  const modalOpenRef = useRef(newMachineOpen);
  modalOpenRef.current = newMachineOpen;

  const handleClose = () => {
    if (creatingMachine && !creatingMachine.error) {
      setCreatingMachine(prev => (prev ? { ...prev, minimized: true } : null));
    } else if (creatingMachine?.error) {
      setCreatingMachine(null);
    }
    setNewMachineOpen(false);
    form.setAppearanceOpen(false);
  };

  useEffect(() => {
    if (!newMachineOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isComposingKey(event)) handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (!newMachineOpen) return null;

  const activeShape = creatingMachine?.shape ?? form.shape;
  const activeColor = creatingMachine?.color ?? form.color;
  const activeName = creatingMachine?.name ?? form.name;
  const meta = COMPUTER_SHAPE_META[activeShape];
  const collaboratorCount = creatingMachine
    ? creatingMachine.inviteCount
    : form.selectedMemberIds.length + form.inviteList.length;
  const liveCompute = creatingMachine?.projectId
    ? poolState.compute[creatingMachine.projectId]
    : undefined;

  const handleCreate = async () => {
    const trimmedName = form.name.trim();
    if (!form.targetOrg || !trimmedName) return;
    const pendingEmails = parseInviteEmails(form.inviteEmail);
    const allInvites = [...new Set([...form.inviteList, ...pendingEmails])];
    if (pendingEmails.length > 0) {
      form.setInviteList(allInvites);
      form.setInviteEmail('');
    }
    const sig = `${form.targetOrg.id}:${trimmedName}`;
    if (!idempotencyRef.current || idempotencyRef.current.sig !== sig) {
      idempotencyRef.current = { sig, key: crypto.randomUUID() };
    }
    await executeCloudMachineCreate({
      targetOrg: form.targetOrg,
      trimmedName,
      shape: form.shape,
      color: form.color,
      ownerChoice: form.ownerChoice,
      selectedMemberIds: form.selectedMemberIds,
      allInvites,
      idempotencyKey: idempotencyRef.current.key,
      onIdempotencyConsumed: () => {
        idempotencyRef.current = null;
      },
      isModalOpen: () => modalOpenRef.current,
      runtime,
    });
  };

  return (
    <div className="ade-modal-backdrop" onClick={handleClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('newCloudMachine')}
        className="ade-new-machine-dialog"
        onClick={e => e.stopPropagation()}
      >
        <div className="ade-new-machine-topbar">
          <span className="ade-new-machine-title">{t('newCloudMachine')}</span>
          <button type="button" className="ade-icon-close-22" aria-label={t('close')} onClick={handleClose}>
            <X size={14} strokeWidth={1.8} />
          </button>
        </div>

        <MachineHeroSlot
          shape={activeShape}
          color={activeColor}
          name={activeName}
          subtitle={`${meta.realName} · ${meta.year}`}
          bootSubtitle={formatBootSubtitle(creatingMachine?.ownerChoice ?? form.ownerChoice, collaboratorCount)}
          dark={dark}
          booting={creatingMachine !== null}
          appearanceOpen={form.appearanceOpen}
          onToggleAppearance={() => form.setAppearanceOpen(o => !o)}
          onNameChange={value => {
            form.setName(value);
            form.setNameEdited(true);
          }}
        />

        <div className="ade-new-machine-body">
          {!creatingMachine ? (
            <NewMachineFormBody
              form={form}
              dark={dark}
              metaLabel={shapeLabel(activeShape)}
              onClose={handleClose}
              onCreate={() => void handleCreate()}
            />
          ) : (
            <MachineBootCard
              creating={creatingMachine}
              liveDetail={liveCompute?.status === 'connecting' ? liveCompute.detail : null}
              onRetry={() => void handleCreate()}
              onKeepWorking={handleClose}
              onDismissError={() => setCreatingMachine(null)}
            />
          )}
        </div>
      </div>
    </div>
  );
}
