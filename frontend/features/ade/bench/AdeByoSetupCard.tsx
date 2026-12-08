'use client';

import React, { useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import {
  BYO_AGENT_CATALOG,
  REASONING_EFFORT_OPTIONS,
  completePersonalAgentAuth,
  installPersonalAgent,
  startPersonalAgentAuth,
  type PersonalAgentAuthStart,
  type PersonalAgentDiscoveryItem,
  type PersonalAgentId,
  type ProjectAgentConfig,
  type ReasoningEffort,
} from './personalAgentApi';

const DEFAULT_HOSTED_MODELS = [
  'Auto (workspace default)',
  'claude-sonnet-4-5',
  'claude-opus-4-1',
  'gpt-5',
  'gemini-2.5-pro',
] as const;

function ByoAuthChallengeBox({
  authData,
  callbackInput,
  submittingCode,
  onCallbackChange,
  onSubmitCallback,
}: {
  authData: PersonalAgentAuthStart;
  callbackInput: string;
  submittingCode: boolean;
  onCallbackChange: (next: string) => void;
  onSubmitCallback: () => void;
}) {
  const [copiedCode, setCopiedCode] = useState(false);
  const authUrl = authData.auth_url || authData.verification_uri || null;
  if (authData.already_authenticated) return null;

  return (
    <div className="ade-byo-auth-box">
      {authData.instructions && <p className="ade-byo-auth-note">{authData.instructions}</p>}
      {authData.user_code && (
        <div className="ade-byo-code-row">
          <code className="ade-byo-user-code">{authData.user_code}</code>
          <button
            type="button"
            className="ade-btn ade-btn-secondary"
            onClick={() => {
              void navigator.clipboard?.writeText(authData.user_code ?? '');
              setCopiedCode(true);
              window.setTimeout(() => setCopiedCode(false), 1500);
            }}
          >
            <Copy size={12} />
            <span>{copiedCode ? 'Copied' : 'Copy code'}</span>
          </button>
        </div>
      )}
      {authUrl && (
        <a href={authUrl} target="_blank" rel="noopener noreferrer" className="ade-byo-auth-link">
          <ExternalLink size={12} />
          <span>Open provider sign-in page</span>
        </a>
      )}
      <div className="ade-byo-callback-row">
        <input
          type="text"
          className="ade-collab-email-input"
          placeholder="Paste callback URL or verification code…"
          value={callbackInput}
          onChange={e => onCallbackChange(e.target.value)}
        />
        <button
          type="button"
          className="ade-btn ade-btn-primary"
          disabled={submittingCode || !callbackInput.trim()}
          onClick={onSubmitCallback}
        >
          {submittingCode ? 'Verifying…' : 'Complete'}
        </button>
      </div>
    </div>
  );
}

export function AdeByoSetupCard({
  projectId,
  agent,
  onCompleted,
  onClose,
}: {
  projectId: string;
  agent: PersonalAgentDiscoveryItem;
  onCompleted: () => void;
  onClose: () => void;
}) {
  const [installing, setInstalling] = useState(false);
  const [installed, setInstalled] = useState(agent.installed);
  const [startingAuth, setStartingAuth] = useState(false);
  const [authData, setAuthData] = useState<PersonalAgentAuthStart | null>(null);
  const [callbackInput, setCallbackInput] = useState('');
  const [submittingCode, setSubmittingCode] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleInstall = async () => {
    setInstalling(true);
    setError(null);
    try {
      await installPersonalAgent(projectId, agent.id);
      setInstalled(true);
      onCompleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to install ${agent.label}.`);
    } finally {
      setInstalling(false);
    }
  };

  const handleStartAuth = async () => {
    setStartingAuth(true);
    setError(null);
    try {
      const res = await startPersonalAgentAuth(projectId, agent.id);
      setAuthData(res);
      if (res.already_authenticated) onCompleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to start sign-in for ${agent.label}.`);
    } finally {
      setStartingAuth(false);
    }
  };

  const handleSubmitCallback = async () => {
    if (!callbackInput.trim()) return;
    setSubmittingCode(true);
    setError(null);
    try {
      await completePersonalAgentAuth(projectId, agent.id, callbackInput);
      setCallbackInput('');
      onCompleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to complete authentication.');
    } finally {
      setSubmittingCode(false);
    }
  };

  return (
    <div className="ade-byo-setup-card" role="region" aria-label={`Set up ${agent.label}`}>
      <div className="ade-byo-setup-header">
        <div className="ade-byo-setup-title">
          <Terminal size={14} strokeWidth={1.8} />
          <span>Set up {agent.label} on Personal Cloud VM</span>
        </div>
        <button type="button" className="ade-icon-close-22" aria-label="Close setup" onClick={onClose}>
          <X size={12} />
        </button>
      </div>

      <div className="ade-byo-setup-steps">
        <div className="ade-byo-step-row" data-done={installed ? 'true' : 'false'}>
          <span className="ade-byo-step-num">{installed ? <Check size={12} /> : '1'}</span>
          <div className="ade-byo-step-copy">
            <div className="ade-byo-step-label">Install {agent.label} CLI</div>
            <div className="ade-byo-step-sub">
              {installed ? 'Installed in your persistent personal VM' : 'Installs into /home/node/.local'}
            </div>
          </div>
          {!installed && (
            <button
              type="button"
              className="ade-btn ade-btn-secondary"
              disabled={installing}
              onClick={() => void handleInstall()}
            >
              {installing ? <AdeSpinner size={11} ariaLabel="Installing" /> : <Download size={12} />}
              <span>{installing ? 'Installing…' : 'Install'}</span>
            </button>
          )}
        </div>

        <div className="ade-byo-step-row" data-done={agent.authenticated ? 'true' : 'false'}>
          <span className="ade-byo-step-num">{agent.authenticated ? <Check size={12} /> : '2'}</span>
          <div className="ade-byo-step-copy">
            <div className="ade-byo-step-label">Sign in with your account</div>
            <div className="ade-byo-step-sub">
              {agent.authenticated
                ? 'Authenticated and ready'
                : 'Uses headless PKCE or device-code sign-in'}
            </div>
          </div>
          {installed && !agent.authenticated && (
            <button
              type="button"
              className="ade-btn ade-btn-primary"
              disabled={startingAuth}
              onClick={() => void handleStartAuth()}
            >
              {startingAuth ? <AdeSpinner size={11} ariaLabel="Starting auth" /> : <KeyRound size={12} />}
              <span>{startingAuth ? 'Starting…' : 'Sign in'}</span>
            </button>
          )}
        </div>
      </div>

      {authData && (
        <ByoAuthChallengeBox
          authData={authData}
          callbackInput={callbackInput}
          submittingCode={submittingCode}
          onCallbackChange={setCallbackInput}
          onSubmitCallback={() => void handleSubmitCallback()}
        />
      )}

      {error && <div className="ade-boot-error">{error}</div>}
    </div>
  );
}

function byoStatusLabel(item: PersonalAgentDiscoveryItem): string {
  if (!item.installed) return 'Set up';
  if (!item.authenticated) return 'Sign in';
  return 'Ready';
}

function SessionMenuHostedList({
  hostedAgents,
  providerKind,
  selectedAgentId,
  activeHostedId,
  onSelectHosted,
  onClose,
}: {
  hostedAgents: readonly ProjectAgentConfig[];
  providerKind: 'hosted' | 'byo';
  selectedAgentId: string | null;
  activeHostedId: string | null;
  onSelectHosted: (agentId: string | null) => void;
  onClose: () => void;
}) {
  if (hostedAgents.length === 0) {
    return (
      <button
        type="button"
        role="menuitem"
        className="ade-session-model-row"
        data-active={providerKind === 'hosted' ? 'true' : 'false'}
        onClick={() => {
          onSelectHosted(null);
          onClose();
        }}
      >
        <div className="ade-session-model-info">
          <span className="ade-session-model-name">PuppyOne Agent</span>
          <span className="ade-session-model-sub">Managed Cloud Pi · Workspace files &amp; shell</span>
        </div>
        {providerKind === 'hosted' && <Check size={14} strokeWidth={2} />}
      </button>
    );
  }
  return (
    <>
      {hostedAgents.map(agent => {
        const active =
          providerKind === 'hosted' &&
          (selectedAgentId === agent.id || (!selectedAgentId && agent.id === activeHostedId));
        return (
          <button
            key={agent.id}
            type="button"
            role="menuitem"
            className="ade-session-model-row"
            data-active={active ? 'true' : 'false'}
            onClick={() => {
              onSelectHosted(agent.id);
              onClose();
            }}
          >
            <div className="ade-session-model-info">
              <span className="ade-session-model-name">{agent.name}</span>
              <span className="ade-session-model-sub">
                {agent.model || 'Managed Cloud Pi · Workspace files & shell'}
              </span>
            </div>
            {active && <Check size={14} strokeWidth={2} />}
          </button>
        );
      })}
    </>
  );
}

function SessionMenuByoList({
  byoAgents,
  byoLoading,
  providerKind,
  selectedPersonalAgentId,
  onRefreshByo,
  onSelectByo,
  onClose,
}: {
  byoAgents: readonly PersonalAgentDiscoveryItem[];
  byoLoading: boolean;
  providerKind: 'hosted' | 'byo';
  selectedPersonalAgentId: PersonalAgentId | null;
  onRefreshByo: () => void;
  onSelectByo: (agent: PersonalAgentDiscoveryItem) => void;
  onClose: () => void;
}) {
  return (
    <>
      <div className="ade-session-popover-caption-row">
        <span className="ade-session-popover-caption">Personal CLI (BYO)</span>
        <button
          type="button"
          className="ade-row-icon-btn"
          title="Refresh installed CLIs"
          aria-label="Refresh personal CLIs"
          onClick={onRefreshByo}
        >
          <RefreshCw size={11} className={byoLoading ? 'ade-spin' : undefined} />
        </button>
      </div>
      {BYO_AGENT_CATALOG.map(meta => {
        const discovered = byoAgents.find(a => a.id === meta.id) ?? {
          id: meta.id,
          label: meta.label,
          installed: false,
          authenticated: false,
          models: [],
        };
        const active = providerKind === 'byo' && selectedPersonalAgentId === meta.id;
        const statusLabel = byoStatusLabel(discovered);
        const ready = discovered.installed && discovered.authenticated;
        return (
          <button
            key={meta.id}
            type="button"
            role="menuitem"
            className="ade-session-model-row"
            data-active={active ? 'true' : 'false'}
            onClick={() => {
              onSelectByo(discovered);
              onClose();
            }}
          >
            <div className="ade-session-model-info">
              <span className="ade-session-model-name">{meta.label}</span>
              <span className="ade-session-model-sub">{meta.subtitle}</span>
            </div>
            <span className="ade-byo-status-pill" data-ready={ready ? 'true' : 'false'}>
              {active ? <Check size={13} strokeWidth={2} /> : statusLabel}
            </span>
          </button>
        );
      })}
    </>
  );
}

function SessionMenuModelAndEffort({
  availableModels,
  selectedModel,
  reasoningEffort,
  onSelectModel,
  onSelectReasoningEffort,
}: {
  availableModels: readonly string[];
  selectedModel: string | null;
  reasoningEffort: ReasoningEffort;
  onSelectModel: (model: string | null) => void;
  onSelectReasoningEffort: (effort: ReasoningEffort) => void;
}) {
  return (
    <>
      <div className="ade-session-popover-caption">Model</div>
      <div className="ade-session-model-chips">
        {availableModels.map(m => {
          const isAuto = m === 'Auto (workspace default)';
          const active = isAuto ? !selectedModel : selectedModel === m;
          return (
            <button
              key={m}
              type="button"
              className="ade-session-chip-btn"
              data-active={active ? 'true' : 'false'}
              onClick={() => onSelectModel(isAuto ? null : m)}
            >
              {isAuto ? 'Auto' : m}
            </button>
          );
        })}
      </div>

      <div className="ade-menu-divider" />
      <div className="ade-session-popover-caption">Reasoning effort</div>
      <div className="ade-reasoning-bar" role="group" aria-label="Reasoning effort">
        {REASONING_EFFORT_OPTIONS.map(opt => (
          <button
            key={opt.value}
            type="button"
            className="ade-reasoning-seg"
            aria-pressed={reasoningEffort === opt.value}
            data-active={reasoningEffort === opt.value ? 'true' : 'false'}
            onClick={() => onSelectReasoningEffort(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </>
  );
}

function resolveSessionTriggerMeta(opts: {
  hostedAgents: readonly ProjectAgentConfig[];
  byoAgents: readonly PersonalAgentDiscoveryItem[];
  providerKind: 'hosted' | 'byo';
  selectedAgentId: string | null;
  selectedPersonalAgentId: PersonalAgentId | null;
  selectedModel: string | null;
}) {
  const activeHosted =
    opts.hostedAgents.find(a => a.id === opts.selectedAgentId) ?? opts.hostedAgents[0] ?? null;
  const activeByo = opts.byoAgents.find(a => a.id === opts.selectedPersonalAgentId) ?? null;
  const triggerLabel =
    opts.providerKind === 'byo' && activeByo
      ? activeByo.label
      : activeHosted?.name || 'PuppyOne Agent';
  const modelHint = opts.selectedModel || activeHosted?.model || null;
  const availableModels =
    opts.providerKind === 'byo' && activeByo && activeByo.models.length > 0
      ? activeByo.models
      : DEFAULT_HOSTED_MODELS;
  return { activeHosted, triggerLabel, modelHint, availableModels };
}

export function ComposerSessionMenu({
  dark,
  open,
  hostedAgents,
  byoAgents,
  byoLoading,
  providerKind,
  selectedAgentId,
  selectedPersonalAgentId,
  selectedModel,
  reasoningEffort,
  onToggle,
  onClose,
  onRefreshByo,
  onSelectHosted,
  onSelectByo,
  onSelectModel,
  onSelectReasoningEffort,
}: {
  dark: boolean;
  open: boolean;
  hostedAgents: readonly ProjectAgentConfig[];
  byoAgents: readonly PersonalAgentDiscoveryItem[];
  byoLoading: boolean;
  providerKind: 'hosted' | 'byo';
  selectedAgentId: string | null;
  selectedPersonalAgentId: PersonalAgentId | null;
  selectedModel: string | null;
  reasoningEffort: ReasoningEffort;
  onToggle: () => void;
  onClose: () => void;
  onRefreshByo: () => void;
  onSelectHosted: (agentId: string | null) => void;
  onSelectByo: (agent: PersonalAgentDiscoveryItem) => void;
  onSelectModel: (model: string | null) => void;
  onSelectReasoningEffort: (effort: ReasoningEffort) => void;
}) {
  const { activeHosted, triggerLabel, modelHint, availableModels } = resolveSessionTriggerMeta({
    hostedAgents,
    byoAgents,
    providerKind,
    selectedAgentId,
    selectedPersonalAgentId,
    selectedModel,
  });

  return (
    <div className="ade-session-menu-anchor">
      <button
        type="button"
        className="ade-session-trigger"
        data-open={open ? 'true' : 'false'}
        onClick={onToggle}
      >
        {providerKind === 'byo' ? (
          <Terminal size={15} strokeWidth={1.8} style={{ color: 'var(--po-text-muted)' }} />
        ) : (
          <img
            src={dark ? '/icons/agents/built-in-agent-dark.svg' : '/icons/agents/built-in-agent.svg'}
            alt=""
            width={17}
            height={17}
            draggable={false}
            className="ade-agent-brand-icon"
            style={{ width: 17, height: 17 }}
          />
        )}
        <span className="ade-session-trigger-label">{triggerLabel}</span>
        {modelHint && <span className="ade-session-trigger-model">{modelHint}</span>}
        <ChevronDown size={12} strokeWidth={2} />
      </button>

      {open && (
        <div className="ade-session-popover ade-session-popover-wide" role="menu">
          <div className="ade-session-popover-caption">Cloud Agent</div>
          <SessionMenuHostedList
            hostedAgents={hostedAgents}
            providerKind={providerKind}
            selectedAgentId={selectedAgentId}
            activeHostedId={activeHosted?.id ?? null}
            onSelectHosted={onSelectHosted}
            onClose={onClose}
          />

          <div className="ade-menu-divider" />
          <SessionMenuByoList
            byoAgents={byoAgents}
            byoLoading={byoLoading}
            providerKind={providerKind}
            selectedPersonalAgentId={selectedPersonalAgentId}
            onRefreshByo={onRefreshByo}
            onSelectByo={onSelectByo}
            onClose={onClose}
          />

          <div className="ade-menu-divider" />
          <SessionMenuModelAndEffort
            availableModels={availableModels}
            selectedModel={selectedModel}
            reasoningEffort={reasoningEffort}
            onSelectModel={onSelectModel}
            onSelectReasoningEffort={onSelectReasoningEffort}
          />
        </div>
      )}
    </div>
  );
}
