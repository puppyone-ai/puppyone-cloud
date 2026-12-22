'use client';

import React, { useState } from 'react';
import { useOptionalWorkspaceNavigation } from '@/features/workspace/navigation';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  LayoutGrid,
  List,
  ListTree,
  RefreshCw,
  Settings2,
  Trash2,
} from 'lucide-react';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import { ComputerMark } from '../computer/ComputerMark';
import {
  COMPUTER_COLORS,
  COMPUTER_SHAPES,
  COMPUTER_SHAPE_META,
  colorLabel,
  shapeLabel,
  computerBannerSurfaceCss,
  computerMarkBodyHex,
} from '../computer/computerShapes';
import {
  LIVERY_FAMILIES,
  formatLiverySerial,
  rerollLiverySeed,
  resolveSpaceLivery,
} from '../livery/liveryEngine';
import { LIVERY_LABELS, resolveBannerStyle } from '../livery/liveryHelpers';
import { LiveryBanner } from '../livery/LiveryBanner';
import { useAdeRuntime } from '../store/adeRuntime';
import type { AdeFilesViewMode } from '@/lib/workspacePreferences';
import type { ComputeState, ComputerIdentity } from '../types';
import { useAdeI18n, adeT, type AdeMessageKey } from '../i18n';

function formatComputeStatus(compute: ComputeState): string {
  if (compute.status === 'live') return adeT('dr.running');
  if (compute.status === 'connecting') return compute.detail;
  if (compute.status === 'failed') return 'Offline';
  return adeT('dr.sleepingShort');
}

function DrawerAppearanceSubview({
  machineId,
  displayName,
  identity,
  dark,
}: {
  machineId: string;
  displayName: string;
  identity: ComputerIdentity;
  dark: boolean;
}) {
  const { t } = useAdeI18n();
  const { library } = useAdeRuntime();
  const activeLivery = identity.banner.kind === 'livery' ? identity.banner : null;
  const fallbackSeed = resolveSpaceLivery({ id: machineId }).seed;
  const previewSeed = activeLivery?.seed ?? fallbackSeed;
  const style = resolveBannerStyle(identity.banner, dark, computerBannerSurfaceCss);
  const shapeMeta = COMPUTER_SHAPE_META[identity.shape];

  return (
    <div className="ade-settings-pane ade-subview-push">
      <div className="ade-subview-header">
        <button
          type="button"
          className="ade-subbar-back-label"
          onClick={() => library.setSettingsSubview('overview')}
        >
          <ChevronLeft size={14} strokeWidth={1.7} />
          <span>{t('dr.settings')}</span>
        </button>
        <span className="ade-crumb-sep">/</span>
        <span className="ade-subview-title">{t('dr.appearance')}</span>
      </div>

      <div className="ade-appearance-body">
        <div className="ade-appearance-preview">
          <div className="ade-appearance-preview-strip" style={{ background: style.stripBg }}>
            {identity.banner.kind === 'livery' && (
              <LiveryBanner
                family={identity.banner.family}
                seed={identity.banner.seed}
                edgeScrim
                previewMode
              />
            )}
            <div className="ade-appearance-preview-row" style={{ color: style.fgColor }}>
              <ComputerMark
                shape={identity.shape}
                color={identity.color}
                size={14}
                dark={style.isDarkSurface}
                inkOverride={style.iconInk}
              />
              <span>{displayName}</span>
              <span className="ade-live-dot" />
              <ChevronDown
                size={12}
                strokeWidth={1.9}
                style={{ color: style.mutedColor, marginLeft: 1 }}
              />
            </div>
          </div>
          <div className="ade-appearance-preview-composer" />
        </div>

        {/* Unified "Looks like" section (shape grid + color swatches, matching Rust appearance.rs) */}
        <div className="ade-customize-section">
          <div className="ade-customize-banner-header">
            <span className="ade-customize-label">{t('dr.looksLike')}</span>
            <span className="ade-customize-shape-hint">
              {shapeMeta.realName} · {shapeMeta.year}
            </span>
          </div>
          <div className="ade-shape-grid">
            {COMPUTER_SHAPES.map(shape => (
              <button
                key={shape}
                type="button"
                className="ade-shape-tile ade-shape-tile-lg"
                data-active={identity.shape === shape ? 'true' : 'false'}
                title={`${COMPUTER_SHAPE_META[shape].realName} · ${COMPUTER_SHAPE_META[shape].year}`}
                onClick={() => library.setIdentity(machineId, { ...identity, shape })}
              >
                <ComputerMark shape={shape} color={identity.color} size={21} dark={dark} />
              </button>
            ))}
          </div>
          <div className="ade-color-row ade-color-row-inset">
            {COMPUTER_COLORS.map(swatch => (
              <button
                key={swatch.value}
                type="button"
                className="ade-color-swatch ade-color-swatch-sm"
                data-active={identity.color === swatch.value ? 'true' : 'false'}
                title={colorLabel(swatch.value)}
                aria-label={colorLabel(swatch.value)}
                onClick={() =>
                  library.setIdentity(machineId, { ...identity, color: swatch.value })
                }
              >
                <span
                  className="ade-color-dot ade-color-dot-sm"
                  style={{ backgroundColor: computerMarkBodyHex(swatch.value, dark) }}
                />
              </button>
            ))}
          </div>
        </div>

        <div className="ade-customize-section">
          <div className="ade-customize-banner-header">
            <span className="ade-customize-banner-title-group">
              <span className="ade-customize-label">{t('dr.banner')}</span>
              {activeLivery && (
                <span className="ade-livery-serial">
                  · {LIVERY_LABELS[activeLivery.family]} {formatLiverySerial(activeLivery.seed)}
                </span>
              )}
            </span>
            {activeLivery && (
              <button
                type="button"
                className="ade-livery-reroll"
                onClick={() =>
                  library.setIdentity(machineId, {
                    ...identity,
                    banner: {
                      kind: 'livery',
                      family: activeLivery.family,
                      seed: rerollLiverySeed(activeLivery.seed),
                    },
                  })
                }
              >
                <RefreshCw size={10} strokeWidth={2} />
                <span>{t('dr.reroll')}</span>
              </button>
            )}
          </div>
          <div className="ade-banner-grid">
            <button
              type="button"
              className="ade-banner-tile"
              data-active={identity.banner.kind === 'neutral' ? 'true' : 'false'}
              onClick={() =>
                library.setIdentity(machineId, { ...identity, banner: { kind: 'neutral' } })
              }
            >
              <span className="ade-banner-swatch-ring">
                <span className="ade-banner-preview ade-banner-preview-lg ade-banner-preview-neutral" />
              </span>
              <span className="ade-banner-label">{t('dr.neutral')}</span>
            </button>
            {LIVERY_FAMILIES.map(family => {
              const active = identity.banner.kind === 'livery' && identity.banner.family === family;
              return (
                <button
                  key={family}
                  type="button"
                  className="ade-banner-tile"
                  data-active={active ? 'true' : 'false'}
                  onClick={() =>
                    library.setIdentity(machineId, {
                      ...identity,
                      banner: { kind: 'livery', family, seed: previewSeed },
                    })
                  }
                >
                  <span className="ade-banner-swatch-ring">
                    <span className="ade-banner-preview ade-banner-preview-lg">
                      <LiveryBanner family={family} seed={previewSeed} previewMode />
                    </span>
                  </span>
                  <span className="ade-banner-label">{LIVERY_LABELS[family]}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

const FILE_VIEW_OPTIONS: { id: AdeFilesViewMode; label: AdeMessageKey; icon: React.ReactNode }[] = [
  { id: 'icons', label: 'dr.icons', icon: <LayoutGrid size={13} strokeWidth={1.7} /> },
  { id: 'list', label: 'dr.list', icon: <List size={13} strokeWidth={1.7} /> },
  { id: 'outline', label: 'dr.outline', icon: <ListTree size={13} strokeWidth={1.7} /> },
];

function ScreenSettingControl({
  planLocked,
  isSpaceOwner,
  screenInstalled,
  screenEnabled,
  updatingKey,
  onUpgrade,
  onToggleStream,
  onActivate,
}: {
  planLocked: boolean;
  isSpaceOwner: boolean | null;
  screenInstalled: boolean;
  screenEnabled: boolean;
  updatingKey: string | null;
  onUpgrade: () => void;
  onToggleStream: () => void;
  onActivate: () => void;
}) {
  const { t } = useAdeI18n();
  if (planLocked) {
    if (isSpaceOwner === true) {
      return (
        <button type="button" className="ade-inline-link" onClick={onUpgrade}>
          {t('dr.upgradePlan')}
        </button>
      );
    }
    return <span className="ade-info-muted">{t('dr.contactSpaceOwner')}</span>;
  }
  if (screenInstalled) {
    return (
      <button
        type="button"
        className="ade-settings-switch"
        role="switch"
        aria-checked={screenEnabled}
        disabled={updatingKey === 'screen_stream'}
        onClick={onToggleStream}
      >
        <span>{screenEnabled ? t('dr.shown') : t('dr.hidden')}</span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className="ade-inline-link"
      disabled={updatingKey === 'activate'}
      onClick={onActivate}
    >
      {updatingKey === 'activate' ? (
        <>
          <AdeSpinner size={11} ariaLabel={t('dr.activatingShort')} />
          <span>{t('dr.activating')}</span>
        </>
      ) : (
        t('dr.activateScreen')
      )}
    </button>
  );
}

function DeleteComputerZone({
  displayName,
  onDelete,
}: {
  displayName: string;
  onDelete: () => Promise<void>;
}) {
  const { t } = useAdeI18n();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  if (!confirmDelete) {
    return (
      <div className="ade-settings-danger-zone">
        <button
          type="button"
          className="ade-settings-danger-btn"
          onClick={() => setConfirmDelete(true)}
        >
          <Trash2 size={14} strokeWidth={1.7} />
          <span>{t('dr.deleteComputerMore')}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="ade-settings-danger-zone">
      <div className="ade-settings-danger-confirm">
        <p>Permanently delete &ldquo;{displayName}&rdquo; and all of its files?</p>
        <div className="ade-confirm-actions">
          <button
            type="button"
            className="ade-btn ade-btn-secondary"
            disabled={deleting}
            onClick={() => setConfirmDelete(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="ade-btn ade-btn-danger"
            disabled={deleting}
            onClick={async () => {
              setDeleting(true);
              setDeleteError(null);
              try {
                await onDelete();
                setConfirmDelete(false);
              } catch (err) {
                setDeleteError(
                  err instanceof Error ? err.message : t('dr.deleteMachineFailed'),
                );
              } finally {
                setDeleting(false);
              }
            }}
          >
            {deleting ? t('dr.deleting') : t('dr.deleteComputer')}
          </button>
        </div>
        {deleteError && <div className="ade-drawer-error-bar">{deleteError}</div>}
      </div>
    </div>
  );
}

function deriveMachineSandboxMeta(
  sandbox: ReturnType<typeof useAdeRuntime>['poolState']['sandbox'][string] | undefined,
  targetRef: string | null | undefined,
) {
  const screenFeature = sandbox?.features.find(f => f.id === 'screen_stream') ?? null;
  const screenInstalled = screenFeature?.installed === true;
  const screenEnabled = sandbox?.settings?.screen_stream ?? screenFeature?.enabled ?? screenInstalled;
  const isolatedSandboxes = sandbox?.settings?.isolated_agent_sandboxes ?? false;
  const planLocked =
    sandbox?.desktop_entitled === false || screenFeature?.reason === 'desktop_plan_required';
  const folderLabel = targetRef ? `/workspace (${targetRef})` : '/workspace/repo';
  return { screenInstalled, screenEnabled, isolatedSandboxes, planLocked, folderLabel };
}

/** Exact port of Rust `context_drawer/{computer_settings.rs, appearance.rs}`. */
export function DrawerSettingsPane({
  onOpenProjectSettings,
}: {
  onOpenProjectSettings: () => void;
}) {
  const { t } = useAdeI18n();
  const navigation = useOptionalWorkspaceNavigation();
  const openBilling = () => {
    if (navigation) navigation.navigate('/billing');
    else window.location.assign('/billing');
  };
  const {
    library,
    libraryState,
    pool,
    poolState,
    dark,
    activeMachine,
    getIdentity,
    getSpaceAccess,
    deleteCloudMachine,
    pushNotice,
  } = useAdeRuntime();
  const [updatingSandbox, setUpdatingSandbox] = useState<string | null>(null);
  const [sandboxError, setSandboxError] = useState<string | null>(null);
  const [returnedFromAppearance, setReturnedFromAppearance] = useState(false);

  if (!activeMachine) return null;

  const identity = getIdentity(activeMachine.id);
  const displayName = identity.name || activeMachine.name;
  const compute = pool.getComputeState(activeMachine.id);
  const workspaceMeta = poolState.workspaces[activeMachine.id] ?? null;
  const sandboxMeta = deriveMachineSandboxMeta(
    poolState.sandbox[activeMachine.id],
    workspaceMeta?.target_ref,
  );
  const { settingsSubview, filesView } = libraryState.drawer;

  if (settingsSubview === 'appearance') {
    if (!returnedFromAppearance) setReturnedFromAppearance(true);
    return (
      <DrawerAppearanceSubview
        machineId={activeMachine.id}
        displayName={displayName}
        identity={identity}
        dark={dark}
      />
    );
  }

  const handleSandboxPatch = async (
    key: string,
    patch: { desktop?: boolean; screen_stream?: boolean; isolated_agent_sandboxes?: boolean; apply_now?: boolean },
  ) => {
    setUpdatingSandbox(key);
    setSandboxError(null);
    try {
      await pool.updateSandboxSettings(activeMachine.id, patch);
      if (patch.apply_now) {
        pushNotice(t('dr.screenActivated'), 'success');
        library.openDrawerSurface('screen');
      }
    } catch (err) {
      setSandboxError(err instanceof Error ? err.message : t('dr.settingsFailed'));
    } finally {
      setUpdatingSandbox(null);
    }
  };

  const shapeMeta = COMPUTER_SHAPE_META[identity.shape];
  const bannerStyle = resolveBannerStyle(identity.banner, dark, computerBannerSurfaceCss);

  return (
    <div className={returnedFromAppearance ? 'ade-settings-pane ade-subview-pop' : 'ade-settings-pane'}>
      <div className="ade-settings-overview">
        <div className="ade-settings-zebra-table">
          <div className="ade-info-row" data-zebra="even">
            <span className="ade-info-key">{t('dr.name')}</span>
            <span className="ade-info-val">{displayName}</span>
          </div>
          <div className="ade-info-row" data-zebra="odd">
            <span className="ade-info-key">{t('dr.status')}</span>
            <span className="ade-info-val ade-info-status">
              {compute.status === 'live' && <span className="ade-live-dot" />}
              <span>{formatComputeStatus(compute)}</span>
            </span>
          </div>
          <div className="ade-info-row" data-zebra="even">
            <span className="ade-info-key">{t('dr.folder')}</span>
            <span className="ade-info-val ade-info-mono">{sandboxMeta.folderLabel}</span>
          </div>
          <div className="ade-info-row" data-zebra="odd">
            <span className="ade-info-key">{t('dr.screen')}</span>
            <span className="ade-info-val">
              <ScreenSettingControl
                planLocked={sandboxMeta.planLocked}
                isSpaceOwner={getSpaceAccess(activeMachine.id).isSpaceOwner}
                screenInstalled={sandboxMeta.screenInstalled}
                screenEnabled={sandboxMeta.screenEnabled}
                updatingKey={updatingSandbox}
                onUpgrade={openBilling}
                onToggleStream={() =>
                  void handleSandboxPatch('screen_stream', {
                    screen_stream: !sandboxMeta.screenEnabled,
                  })
                }
                onActivate={() =>
                  void handleSandboxPatch('activate', {
                    desktop: true,
                    screen_stream: true,
                    apply_now: true,
                  })
                }
              />
            </span>
          </div>
          <div className="ade-info-row" data-zebra="even">
            <span className="ade-info-key">{t('dr.isolated')}</span>
            <span className="ade-info-val">
              <button
                type="button"
                className="ade-settings-switch"
                role="switch"
                aria-checked={sandboxMeta.isolatedSandboxes}
                disabled={updatingSandbox === 'isolated'}
                onClick={() =>
                  void handleSandboxPatch('isolated', {
                    isolated_agent_sandboxes: !sandboxMeta.isolatedSandboxes,
                  })
                }
              >
                <span>{sandboxMeta.isolatedSandboxes ? t('dr.on') : t('dr.off')}</span>
              </button>
            </span>
          </div>
          <div className="ade-info-row" data-zebra="odd">
            <span className="ade-info-key">{t('dr.filesView')}</span>
            <div className="ade-segmented-mini">
              {FILE_VIEW_OPTIONS.map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  className="ade-segmented-mini-btn"
                  data-active={filesView === opt.id ? 'true' : 'false'}
                  onClick={() => library.setFilesView(opt.id)}
                >
                  {opt.icon}
                  <span>{t(opt.label)}</span>
                </button>
              ))}
            </div>
          </div>
          <button
            type="button"
            className="ade-settings-nav-row"
            data-zebra="even"
            onClick={() => library.setSettingsSubview('appearance')}
          >
            <span className="ade-info-key">{t('dr.appearance')}</span>
            <span className="ade-settings-nav-trailing">
              <span
                className="ade-settings-banner-chip"
                style={{ background: bannerStyle.stripBg }}
                aria-hidden="true"
              >
                {identity.banner.kind === 'livery' && (
                  <LiveryBanner family={identity.banner.family} seed={identity.banner.seed} previewMode />
                )}
              </span>
              <ComputerMark shape={identity.shape} color={identity.color} size={15} dark={dark} />
              <span className="ade-info-val">{shapeLabel(identity.shape)}</span>
              <ChevronRight size={13} strokeWidth={1.8} style={{ color: 'var(--po-text-subtle)' }} />
            </span>
          </button>
        </div>

        {sandboxError && <div className="ade-drawer-error-bar">{sandboxError}</div>}

        {activeMachine.canManage && (
          <div className="ade-settings-actions-row">
            <button type="button" className="ade-btn ade-btn-secondary" onClick={onOpenProjectSettings}>
              <Settings2 size={13} strokeWidth={1.7} />
              <span>{t('dr.projectSettings')}</span>
            </button>
          </div>
        )}

        {activeMachine.canDelete && (
          <DeleteComputerZone
            displayName={displayName}
            onDelete={() => deleteCloudMachine(activeMachine.id)}
          />
        )}
      </div>
    </div>
  );
}
