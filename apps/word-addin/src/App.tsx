import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  EyeOff,
  FileCheck2,
  FileEdit,
  Link2,
  Lock,
  LogOut,
  MessageSquarePlus,
  RefreshCw,
  Scale,
  Search,
  Shield,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type {
  MatterLocality,
  WordAnonymizeItem,
  WordAnonymizePlanResult,
  WordCheckDocumentResult,
  WordExplainResult,
  WordFallbackResult,
  WordFallbackStance,
  WordFillTemplateItem,
  WordFillTemplatePlanResult,
  WordPartySide,
  WordReviewResult,
  WordScope,
} from '@counsel-os/contracts';
import {
  clearSessionConnection,
  DaemonRpcError,
  defaultDaemonUrl,
  loadSessionConnection,
  saveSessionConnection,
  WordDaemonClient,
  type MatterSummary,
  type ProcessSummary,
  type WorkspaceInfoResult,
} from './daemon-client';
import {
  evaluateProviderForLocality,
  privacyBadgeInfo,
  type ProviderSummary,
} from './policy';
import {
  createMockWordBridge,
  createOfficeWordBridge,
  type WordHostBridge,
} from './word-bridge';

type ActionTab = 'review' | 'clause' | 'qa' | 'anonymize' | 'fill';

const PARTY_SIDES: Array<{ value: WordPartySide; label: string }> = [
  { value: 'customer', label: 'Customer' },
  { value: 'vendor', label: 'Vendor' },
  { value: 'buyer', label: 'Buyer' },
  { value: 'seller', label: 'Seller' },
  { value: 'licensor', label: 'Licensor' },
  { value: 'licensee', label: 'Licensee' },
  { value: 'disclosing', label: 'Disclosing Party' },
  { value: 'receiving', label: 'Receiving Party' },
  { value: 'neutral', label: 'Neutral / Balanced' },
];

const STANCES: Array<{ value: WordFallbackStance; label: string }> = [
  { value: 'balanced', label: 'Balanced commercial' },
  { value: 'protective', label: 'Protective' },
  { value: 'aggressive', label: 'Strong / opening position' },
];

export interface AppProps {
  bridge?: WordHostBridge;
}

export function App({ bridge: providedBridge }: AppProps) {
  const bridge = useMemo<WordHostBridge>(() => {
    if (providedBridge) return providedBridge;
    const office = createOfficeWordBridge();
    return office.isWordHost() ? office : createMockWordBridge();
  }, [providedBridge]);

  const [daemonUrlInput, setDaemonUrlInput] = useState<string>(() => loadSessionConnection()?.daemonUrl ?? defaultDaemonUrl());
  const [tokenInput, setTokenInput] = useState<string>(() => loadSessionConnection()?.token ?? '');
  const [client, setClient] = useState<WordDaemonClient | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);

  // Live workspace & matter state
  const [workspaceInfo, setWorkspaceInfo] = useState<WorkspaceInfoResult | null>(null);
  const [matters, setMatters] = useState<MatterSummary[]>([]);
  const [selectedMatterId, setSelectedMatterId] = useState<string>('');
  const [liveLocality, setLiveLocality] = useState<MatterLocality>('local_only');
  const [policyWarnings, setPolicyWarnings] = useState<string[]>([]);
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>('');
  const [processes, setProcesses] = useState<ProcessSummary[]>([]);
  const [selectedLawPackId, setSelectedLawPackId] = useState<string>('');

  // Task-pane interaction state
  const [scope, setScope] = useState<WordScope>('selection');
  const [activeTab, setActiveTab] = useState<ActionTab>('review');
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{ tone: 'ok' | 'danger' | 'warn' | 'info'; text: string } | null>(null);

  // Action outputs
  const [reviewInstructions, setReviewInstructions] = useState('');
  const [reviewResult, setReviewResult] = useState<WordReviewResult | null>(null);

  const [explainResult, setExplainResult] = useState<WordExplainResult | null>(null);
  const [partySide, setPartySide] = useState<WordPartySide>('customer');
  const [stance, setStance] = useState<WordFallbackStance>('balanced');
  const [fallbackInstructions, setFallbackInstructions] = useState('');
  const [fallbackResult, setFallbackResult] = useState<WordFallbackResult | null>(null);

  const [qaResult, setQaResult] = useState<WordCheckDocumentResult | null>(null);

  const [anonUseModel, setAnonUseModel] = useState(false);
  const [anonIncludeAmounts, setAnonIncludeAmounts] = useState(false);
  const [anonPlan, setAnonPlan] = useState<WordAnonymizePlanResult | null>(null);
  const [anonItems, setAnonItems] = useState<WordAnonymizeItem[]>([]);

  const [fillTermSheet, setFillTermSheet] = useState('');
  const [fillUseModel, setFillUseModel] = useState(true);
  const [fillPlan, setFillPlan] = useState<WordFillTemplatePlanResult | null>(null);
  const [fillItems, setFillItems] = useState<WordFillTemplateItem[]>([]);

  const prevMatterIdRef = useRef<string>('');
  const clearActionResults = useCallback(() => {
    setReviewResult(null);
    setExplainResult(null);
    setFallbackResult(null);
    setQaResult(null);
    setAnonPlan(null);
    setAnonItems([]);
    setFillPlan(null);
    setFillItems([]);
    setStatusMessage(null);
  }, []);

  const selectedProvider = useMemo(
    () => providers.find(p => p.id === selectedProviderId) ?? null,
    [providers, selectedProviderId],
  );
  const providerPolicyCheck = useMemo(
    () => evaluateProviderForLocality(liveLocality, selectedProvider),
    [liveLocality, selectedProvider],
  );
  const badge = useMemo(() => privacyBadgeInfo(liveLocality), [liveLocality]);

  const refreshMatterPolicy = useCallback(async (c: WordDaemonClient, matterId: string, fallbackLoc: MatterLocality) => {
    if (!matterId) {
      setLiveLocality(fallbackLoc);
      setPolicyWarnings([]);
      return;
    }
    try {
      const policy = await c.getMatterPolicy(matterId);
      setLiveLocality(policy.locality ?? 'local_only');
      setPolicyWarnings(policy.warnings ?? []);
    } catch {
      // Fail closed if live matter policy cannot be verified
      setLiveLocality('local_only');
      setPolicyWarnings(['Could not verify live matter privacy policy; failing closed to Local Only.']);
    }
  }, []);

  const hydrateFromDaemon = useCallback(
    async (c: WordDaemonClient) => {
      const [ws, matterList, procList] = await Promise.all([
        c.workspaceInfo(),
        c.listMatters(),
        c.listProcesses().catch(() => ({ processes: [] })),
      ]);
      const mappedProviders: ProviderSummary[] = (ws.providers ?? []).map(p => {
        const capLoc = p.capabilities?.locality ?? p.locality;
        const auth = p.capabilities?.auth;
        const isEnterprise = auth === 'azure' || auth === 'sigv4' || auth === 'gcp';
        const effectiveLoc: ProviderSummary['locality'] =
          capLoc === 'local' ? 'local' : isEnterprise ? 'enterprise' : 'cloud';
        return {
          id: p.id,
          vendor: p.vendor,
          locality: effectiveLoc,
          enterpriseApproved: capLoc === 'local' || isEnterprise,
          available: true,
          ...(p.localityReason ? { reason: p.localityReason } : {}),
        };
      });

      setWorkspaceInfo(ws);
      setMatters(matterList);
      setProviders(mappedProviders);
      setProcesses(procList.processes ?? []);

      const nextMatterId =
        selectedMatterId && matterList.some(m => m.id === selectedMatterId)
          ? selectedMatterId
          : (matterList[0]?.id ?? '');
      setSelectedMatterId(nextMatterId);

      const defaultProv =
        ws.defaultProviderId && mappedProviders.some(p => p.id === ws.defaultProviderId)
          ? ws.defaultProviderId
          : (mappedProviders[0]?.id ?? '');
      setSelectedProviderId(prev =>
        prev && mappedProviders.some(p => p.id === prev) ? prev : defaultProv,
      );

      await refreshMatterPolicy(c, nextMatterId, ws.workspaceLocality ?? 'local_only');
    },
    [refreshMatterPolicy, selectedMatterId],
  );

  const handleConnect = useCallback(
    async (urlStr: string, tok: string) => {
      setConnecting(true);
      setConnectError(null);
      try {
        const nextClient = new WordDaemonClient({ daemonUrl: urlStr, token: tok });
        await hydrateFromDaemon(nextClient);
        saveSessionConnection({ daemonUrl: nextClient.baseUrl, token: tok.trim() });
        setClient(nextClient);
        setStatusMessage({ tone: 'ok', text: `Connected locally to ${nextClient.baseUrl}.` });
      } catch (err) {
        setClient(null);
        setConnectError(err instanceof Error ? err.message : String(err));
      } finally {
        setConnecting(false);
      }
    },
    [hydrateFromDaemon],
  );

  // Auto-reconnect from sessionStorage on reload
  useEffect(() => {
    const saved = loadSessionConnection();
    if (saved) {
      void handleConnect(saved.daemonUrl, saved.token);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Clear stale results and re-fetch authoritative live matter policy whenever active matter changes
  useEffect(() => {
    if (prevMatterIdRef.current && prevMatterIdRef.current !== selectedMatterId) {
      clearActionResults();
    }
    prevMatterIdRef.current = selectedMatterId;
    if (!client) return;
    void refreshMatterPolicy(client, selectedMatterId, workspaceInfo?.workspaceLocality ?? 'local_only');
  }, [client, selectedMatterId, workspaceInfo?.workspaceLocality, refreshMatterPolicy, clearActionResults]);

  const handleDisconnect = async () => {
    try {
      await client?.revokeSelfSession();
    } catch {
      /* ignore if admin token or already revoked */
    }
    clearSessionConnection();
    clearActionResults();
    setClient(null);
    setTokenInput('');
  };

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setStatusMessage(null);
    try {
      await fn();
    } catch (err) {
      const msg =
        err instanceof DaemonRpcError && err.code === 'privacy_violation'
          ? `Privacy Policy Blocked: ${err.message}`
          : err instanceof Error
            ? err.message
            : String(err);
      setStatusMessage({ tone: 'danger', text: msg });
    } finally {
      setBusy(false);
    }
  };

  // ── Word Action Handlers ────────────────────────────────────────────────

  const handleReview = () =>
    runAction(async () => {
      if (!client || !selectedMatterId) throw new Error('Select a matter first.');
      if (!providerPolicyCheck.allowed) throw new Error(providerPolicyCheck.reason ?? 'Provider blocked by matter privacy policy.');
      const snap = await bridge.getDocumentSnapshot(scope);
      const res = await client.review({
        matterId: selectedMatterId,
        text: snap.text,
        scope: snap.scope,
        providerId: selectedProviderId || undefined,
        lawPackId: selectedLawPackId || undefined,
        instructions: reviewInstructions.trim() || undefined,
      });
      setReviewResult(res);
      setLiveLocality(res.locality);
      setStatusMessage({
        tone: 'ok',
        text: `Reviewed ${res.scope === 'selection' ? 'selection' : 'full document'} (${res.findings.length} finding${res.findings.length === 1 ? '' : 's'}). Review each proposal before applying.`,
      });
    });

  const handleExplain = () =>
    runAction(async () => {
      if (!client || !selectedMatterId) throw new Error('Select a matter first.');
      if (!providerPolicyCheck.allowed) throw new Error(providerPolicyCheck.reason ?? 'Provider blocked by matter privacy policy.');
      const snap = await bridge.getDocumentSnapshot(scope);
      const res = await client.explain({
        matterId: selectedMatterId,
        text: snap.text,
        scope: snap.scope,
        providerId: selectedProviderId || undefined,
      });
      setExplainResult(res);
      setLiveLocality(res.locality);
    });

  const handleDraftFallback = () =>
    runAction(async () => {
      if (!client || !selectedMatterId) throw new Error('Select a matter first.');
      if (!providerPolicyCheck.allowed) throw new Error(providerPolicyCheck.reason ?? 'Provider blocked by matter privacy policy.');
      const snap = await bridge.getDocumentSnapshot(scope);
      const res = await client.draftFallback({
        matterId: selectedMatterId,
        text: snap.text,
        partySide,
        stance,
        instructions: fallbackInstructions.trim() || undefined,
        providerId: selectedProviderId || undefined,
      });
      setFallbackResult(res);
      setLiveLocality(res.locality);
    });

  const handleRunMechanicalQa = () =>
    runAction(async () => {
      if (!client) throw new Error('Connect to the local daemon first.');
      const snap = await bridge.getDocumentSnapshot('document');
      const res = await client.checkDocument({
        text: snap.text,
        paragraphs: snap.paragraphs,
        documentName: snap.documentName,
      });
      setQaResult(res);
      setStatusMessage({
        tone: res.summary.error > 0 ? 'warn' : 'ok',
        text: `Local mechanical QA complete: ${res.summary.error} error(s), ${res.summary.warning} warning(s), ${res.summary.brackets} open [bracket(s)]. Zero cloud calls.`,
      });
    });

  const handleScanAnonymize = () =>
    runAction(async () => {
      if (!client || !selectedMatterId) throw new Error('Select a matter first.');
      if (anonUseModel && !providerPolicyCheck.allowed) {
        throw new Error(providerPolicyCheck.reason ?? 'Provider blocked by matter privacy policy.');
      }
      // Always scan the full document body so preview occurrence counts match full-body batch apply
      const snap = await bridge.getDocumentSnapshot('document');
      const res = await client.anonymizePlan({
        matterId: selectedMatterId,
        text: snap.text,
        useModel: anonUseModel,
        includeAmounts: anonIncludeAmounts,
        providerId: anonUseModel ? selectedProviderId || undefined : undefined,
      });
      setAnonPlan(res);
      setAnonItems(res.items);
      setLiveLocality(res.locality);
      setStatusMessage({
        tone: 'info',
        text: `Detected ${res.items.length} candidate replacement(s) across the full document. Inspect and uncheck anything to keep, then click Apply.`,
      });
    });

  const handleApplyAnonymize = () =>
    runAction(async () => {
      const approved = anonItems.filter(i => i.approved && i.replacement.trim());
      if (approved.length === 0) throw new Error('Approve at least one replacement before applying to Word.');
      const report = await bridge.applyBatchReplacements(
        anonItems.map(i => ({
          id: i.id,
          find: i.original,
          replace: i.replacement,
          approved: i.approved,
          expectedOccurrences: i.occurrences,
        })),
        { trackChanges: true },
      );
      if (report.error) {
        setStatusMessage({ tone: 'danger', text: report.error });
        return;
      }
      const mismatchNote =
        report.mismatchCount > 0
          ? ` ${report.mismatchCount} item(s) skipped due to count mismatch — re-scan before applying.`
          : '';
      const trackedReminder =
        report.appliedCount > 0 && report.trackedChangesEnabled
          ? ' Not safe to share until you Accept All Changes and clear document metadata.'
          : '';
      setStatusMessage({
        tone: report.mismatchCount > 0 || report.appliedCount === 0 ? 'warn' : 'ok',
        text: `Applied ${report.appliedCount} anonymization replacement(s) with Track Changes ${report.trackedChangesEnabled ? 'ON' : 'off'} (${report.skippedCount} skipped).${mismatchNote}${trackedReminder}`,
      });
    });

  const handleScanFillTemplate = () =>
    runAction(async () => {
      if (!client || !selectedMatterId) throw new Error('Select a matter first.');
      if (fillUseModel && !providerPolicyCheck.allowed) {
        throw new Error(providerPolicyCheck.reason ?? 'Provider blocked by matter privacy policy.');
      }
      // Always scan the full document body so preview occurrence counts match full-body batch apply
      const snap = await bridge.getDocumentSnapshot('document');
      const res = await client.fillTemplatePlan({
        matterId: selectedMatterId,
        text: snap.text,
        termSheetText: fillTermSheet.trim() || undefined,
        useModel: fillUseModel,
        providerId: fillUseModel ? selectedProviderId || undefined : undefined,
      });
      setFillPlan(res);
      setFillItems(res.items);
      setLiveLocality(res.locality);
      setStatusMessage({
        tone: 'info',
        text: `Scanned ${res.items.length} placeholder(s) across the full document: ${res.resolvedCount} resolved, ${res.unresolvedCount} need input. Review before applying.`,
      });
    });

  const handleApplyFillTemplate = () =>
    runAction(async () => {
      const approved = fillItems.filter(i => i.approved && (i.proposedValue ?? '').trim().length > 0);
      if (approved.length === 0) throw new Error('Approve at least one populated placeholder before applying to Word.');
      const report = await bridge.applyBatchReplacements(
        fillItems.map(i => ({
          id: i.id,
          find: i.placeholder,
          replace: (i.proposedValue ?? '').trim(),
          approved: i.approved && Boolean((i.proposedValue ?? '').trim()),
          expectedOccurrences: i.occurrences,
        })),
        { trackChanges: true },
      );
      if (report.error) {
        setStatusMessage({ tone: 'danger', text: report.error });
        return;
      }
      const mismatchNote =
        report.mismatchCount > 0
          ? ` ${report.mismatchCount} item(s) skipped due to count mismatch — re-scan before applying.`
          : '';
      setStatusMessage({
        tone: report.mismatchCount > 0 || report.appliedCount === 0 ? 'warn' : 'ok',
        text: `Filled ${report.appliedCount} template placeholder(s) with Track Changes ${report.trackedChangesEnabled ? 'ON' : 'off'} (${report.skippedCount} skipped).${mismatchNote}`,
      });
    });

  // ── Connection View ─────────────────────────────────────────────────────

  if (!client) {
    return (
      <div className="pane-shell">
        <div className="pane-header">
          <div className="pane-brand-row">
            <div className="pane-brand">
              <span className="pane-brand-dot" />
              <span>Counsel OS for Word</span>
            </div>
            <span className="privacy-badge local">
              <Lock size={11} />
              Loopback Only
            </span>
          </div>
        </div>

        <div className="connect-card">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <strong style={{ fontSize: 14 }}>Connect to Local Counsel OS Daemon</strong>
            <span className="muted">
              Talks strictly to <span className="mono">127.0.0.1</span> on this machine with zero cloud relay.
              Paste your per-session Word token from Counsel OS or <span className="mono">bun scripts/sideload.ts --serve</span>.
            </span>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="daemon-url">Local Daemon URL</label>
            <input
              id="daemon-url"
              className="ui-input mono"
              value={daemonUrlInput}
              onChange={e => setDaemonUrlInput(e.target.value)}
              placeholder="https://127.0.0.1:7432"
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="daemon-token">Session Token</label>
            <input
              id="daemon-token"
              type="password"
              className="ui-input mono"
              value={tokenInput}
              onChange={e => setTokenInput(e.target.value)}
              placeholder="cs_word_…"
            />
          </div>

          {connectError && (
            <div className="banner danger" role="alert">
              <ShieldAlert size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{connectError}</span>
            </div>
          )}

          <button
            className="ui-btn ui-btn-primary"
            disabled={connecting || !tokenInput.trim()}
            onClick={() => void handleConnect(daemonUrlInput, tokenInput)}
          >
            <Link2 size={14} />
            {connecting ? 'Connecting…' : 'Connect Locally'}
          </button>

          <div className="muted">
            Host mode: {bridge.isWordHost() ? 'Live Microsoft Word (Office.js)' : 'Standalone preview (Mock Word bridge)'}
          </div>
        </div>
      </div>
    );
  }

  // ── Connected Task Pane ─────────────────────────────────────────────────

  const approvedAnonCount = anonItems.filter(i => i.approved && i.replacement.trim()).length;
  const approvedFillCount = fillItems.filter(i => i.approved && (i.proposedValue ?? '').trim()).length;

  return (
    <div className="pane-shell">
      <header className="pane-header">
        <div className="pane-brand-row">
          <div className="pane-brand">
            <span className="pane-brand-dot" />
            <span>Counsel OS</span>
            {!bridge.isWordHost() && <span className="pill neutral">Preview</span>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span
              className={`privacy-badge ${badge.tone}`}
              title={badge.description}
              data-testid="privacy-badge"
            >
              {badge.tone === 'local' ? <Lock size={11} /> : <Shield size={11} />}
              {badge.label}
            </span>
            <button
              className="ui-btn ui-btn-ghost ui-btn-sm"
              title="Refresh matters & live privacy policy"
              onClick={() => void hydrateFromDaemon(client)}
            >
              <RefreshCw size={12} />
            </button>
            <button
              className="ui-btn ui-btn-ghost ui-btn-sm"
              title="Disconnect & revoke Word session"
              onClick={() => void handleDisconnect()}
            >
              <LogOut size={12} />
            </button>
          </div>
        </div>

        <div className="header-controls">
          <div className="field">
            <label className="field-label" htmlFor="matter-select">Active Matter</label>
            <select
              id="matter-select"
              className="ui-select"
              value={selectedMatterId}
              onChange={e => setSelectedMatterId(e.target.value)}
            >
              {matters.length === 0 ? (
                <option value="">No matters in vault</option>
              ) : (
                matters.map(m => (
                  <option key={m.id} value={m.id}>
                    {m.title}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="provider-select">AI Model</label>
            <select
              id="provider-select"
              className="ui-select"
              value={selectedProviderId}
              onChange={e => setSelectedProviderId(e.target.value)}
            >
              {providers.length === 0 ? (
                <option value="">No providers configured</option>
              ) : (
                providers.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.id} ({p.locality})
                  </option>
                ))
              )}
            </select>
          </div>
        </div>

        {!providerPolicyCheck.allowed && (
          <div className="banner danger" role="alert" data-testid="policy-blocked-banner">
            <ShieldAlert size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{providerPolicyCheck.reason}</span>
          </div>
        )}

        {policyWarnings.length > 0 && (
          <div className="banner warn">
            <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>{policyWarnings.join(' ')}</span>
          </div>
        )}
      </header>

      <div className="scope-bar">
        <span className="muted">Target Scope</span>
        {activeTab === 'review' || activeTab === 'clause' ? (
          <div className="segmented" role="group" aria-label="Word text scope">
            <button
              type="button"
              className={scope === 'selection' ? 'active' : ''}
              onClick={() => setScope('selection')}
            >
              Selection
            </button>
            <button
              type="button"
              className={scope === 'document' ? 'active' : ''}
              onClick={() => setScope('document')}
            >
              Full Document
            </button>
          </div>
        ) : (
          <span className="pill neutral">Full Document</span>
        )}
      </div>

      <nav className="tabs-bar" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'review'}
          className={`tab-btn ${activeTab === 'review' ? 'active' : ''}`}
          onClick={() => setActiveTab('review')}
        >
          Review
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'clause'}
          className={`tab-btn ${activeTab === 'clause' ? 'active' : ''}`}
          onClick={() => setActiveTab('clause')}
        >
          Clause
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'qa'}
          className={`tab-btn ${activeTab === 'qa' ? 'active' : ''}`}
          onClick={() => setActiveTab('qa')}
        >
          QA Check
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'anonymize'}
          className={`tab-btn ${activeTab === 'anonymize' ? 'active' : ''}`}
          onClick={() => setActiveTab('anonymize')}
        >
          Anonymize
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'fill'}
          className={`tab-btn ${activeTab === 'fill' ? 'active' : ''}`}
          onClick={() => setActiveTab('fill')}
        >
          Fill Template
        </button>
      </nav>

      <main className="pane-body">
        {statusMessage && (
          <div className={`banner ${statusMessage.tone}`}>
            <span>{statusMessage.text}</span>
          </div>
        )}

        {/* ── TAB 1: REVIEW AGAINST PLAYBOOK / LAWPACK ──────────────────── */}
        {activeTab === 'review' && (
          <>
            <div className="card">
              <div className="field">
                <label className="field-label" htmlFor="lawpack-select">Compiled LawPack (Optional)</label>
                <select
                  id="lawpack-select"
                  className="ui-select"
                  value={selectedLawPackId}
                  onChange={e => setSelectedLawPackId(e.target.value)}
                >
                  <option value="">Practice Playbook (practice/practice.md)</option>
                  {processes.map(p => (
                    <option key={p.processId} value={p.processId}>
                      {p.name} ({p.processId})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="review-focus">Focus Instructions (Optional)</label>
                <input
                  id="review-focus"
                  className="ui-input"
                  value={reviewInstructions}
                  onChange={e => setReviewInstructions(e.target.value)}
                  placeholder="e.g., Check liability cap, indemnity carve-outs, and payment terms"
                />
              </div>
              <button
                className="ui-btn ui-btn-primary"
                disabled={busy || !selectedMatterId || !providerPolicyCheck.allowed}
                onClick={() => void handleReview()}
              >
                <Scale size={14} />
                {busy ? 'Reviewing…' : `Review ${scope === 'selection' ? 'Selection' : 'Full Document'}`}
              </button>
            </div>

            {reviewResult && (
              <>
                <div className="card">
                  <div className="card-header">
                    <span className="card-title">Playbook Review Summary</span>
                    <span className={`pill ${reviewResult.riskLevel}`}>{reviewResult.riskLevel.toUpperCase()} RISK</span>
                  </div>
                  <div>{reviewResult.summary}</div>
                  <div className="muted">
                    Model: <span className="mono">{reviewResult.providerId}</span> ·{' '}
                    {reviewResult.playbookUsed ? 'Grounded in practice/practice.md' : 'General review'}
                  </div>
                </div>

                {reviewResult.findings.map(f => (
                  <div className="card" key={f.id}>
                    <div className="card-header">
                      <span className="card-title">{f.title}</span>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <span className={`pill ${f.severity}`}>{f.severity}</span>
                        <span className={`pill ${f.grounding.grounded ? 'grounded' : 'warning'}`}>
                          {f.grounding.grounded ? 'Grounded' : 'Unverified quote'}
                        </span>
                      </div>
                    </div>
                    <div className="muted">Playbook basis: {f.playbookBasis}</div>
                    {f.clauseQuote && <div className="quote-box">“{f.clauseQuote}”</div>}
                    <div>{f.analysis}</div>
                    {f.proposedReplacement && (
                      <div className="redline-box">
                        <div className="field-label" style={{ marginBottom: 3 }}>Proposed Replacement</div>
                        {f.proposedReplacement}
                      </div>
                    )}
                    {f.commentText && (
                      <div className="muted">
                        <strong>Comment:</strong> {f.commentText}
                      </div>
                    )}
                    <div className="actions-row">
                      <button
                        className="ui-btn ui-btn-secondary ui-btn-sm"
                        disabled={busy || !f.clauseQuote || !f.grounding.grounded}
                        title={
                          f.grounding.grounded
                            ? 'Select this passage in Word'
                            : 'Quote could not be verified verbatim in the document'
                        }
                        onClick={() =>
                          void runAction(async () => {
                            const loc = await bridge.locateText(f.clauseQuote);
                            setStatusMessage({ tone: loc.found ? 'info' : 'warn', text: loc.message });
                          })
                        }
                      >
                        <Search size={12} /> Locate
                      </button>
                      {f.proposedReplacement && (
                        <button
                          className="ui-btn ui-btn-primary ui-btn-sm"
                          disabled={busy || !f.grounding.grounded}
                          title={
                            f.grounding.grounded
                              ? 'Apply this replacement with Track Changes enabled'
                              : 'Disabled: quote could not be verified verbatim in the document'
                          }
                          onClick={() =>
                            void runAction(async () => {
                              const res = await bridge.applyTrackedEdit({
                                targetQuote: f.clauseQuote,
                                replacementText: f.proposedReplacement!,
                                commentText: f.commentText,
                                trackChanges: true,
                              });
                              setStatusMessage({ tone: res.applied ? 'ok' : 'warn', text: res.message });
                            })
                          }
                        >
                          <FileEdit size={12} /> Apply Tracked Redline
                        </button>
                      )}
                      {f.commentText && (
                        <button
                          className="ui-btn ui-btn-secondary ui-btn-sm"
                          disabled={busy || !f.grounding.grounded}
                          title={
                            f.grounding.grounded
                              ? 'Insert an anchored margin comment without editing text'
                              : 'Disabled: quote could not be verified verbatim in the document'
                          }
                          onClick={() =>
                            void runAction(async () => {
                              const res = await bridge.insertComment(f.clauseQuote, f.commentText!);
                              setStatusMessage({ tone: res.applied ? 'ok' : 'warn', text: res.message });
                            })
                          }
                        >
                          <MessageSquarePlus size={12} /> Comment Only
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </>
            )}
          </>
        )}

        {/* ── TAB 2: EXPLAIN CLAUSE & DRAFT FALLBACK ────────────────────── */}
        {activeTab === 'clause' && (
          <>
            <div className="card">
              <span className="card-title">Explain Clause</span>
              <span className="muted">
                Plain-English breakdown of obligations, party attribution, carve-outs, and grounded quotes.
              </span>
              <button
                className="ui-btn ui-btn-secondary"
                disabled={busy || !selectedMatterId || !providerPolicyCheck.allowed}
                onClick={() => void handleExplain()}
              >
                <BookOpen size={14} /> Explain {scope === 'selection' ? 'Selection' : 'Document'}
              </button>
            </div>

            {explainResult && (
              <div className="card">
                <span className="card-title">Plain-English Explanation</span>
                <div>{explainResult.plainEnglish}</div>
                {explainResult.keyObligations.length > 0 && (
                  <div>
                    <div className="field-label" style={{ marginBottom: 4 }}>Key Obligations</div>
                    <ul style={{ margin: 0, paddingLeft: 16 }}>
                      {explainResult.keyObligations.map((o, i) => (
                        <li key={i}>
                          <strong>{o.party}:</strong> {o.obligation}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {explainResult.risks.length > 0 && (
                  <div>
                    <div className="field-label" style={{ marginBottom: 4 }}>Key Risks & Carve-outs</div>
                    <ul style={{ margin: 0, paddingLeft: 16 }}>
                      {explainResult.risks.map((r, i) => (
                        <li key={i}>{r}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            <div className="card">
              <span className="card-title">Draft Fallback Clause</span>
              <div className="header-controls">
                <div className="field">
                  <label className="field-label" htmlFor="party-side">Representing</label>
                  <select
                    id="party-side"
                    className="ui-select"
                    value={partySide}
                    onChange={e => setPartySide(e.target.value as WordPartySide)}
                  >
                    {PARTY_SIDES.map(p => (
                      <option key={p.value} value={p.value}>{p.label}</option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="stance-select">Stance</label>
                  <select
                    id="stance-select"
                    className="ui-select"
                    value={stance}
                    onChange={e => setStance(e.target.value as WordFallbackStance)}
                  >
                    {STANCES.map(s => (
                      <option key={s.value} value={s.value}>{s.label}</option>
                    ))}
                  </select>
                </div>
              </div>
              <input
                className="ui-input"
                value={fallbackInstructions}
                onChange={e => setFallbackInstructions(e.target.value)}
                placeholder="Optional drafting note (e.g., 12 months fees cap with mutual carve-outs)"
              />
              <button
                className="ui-btn ui-btn-primary"
                disabled={busy || !selectedMatterId || !providerPolicyCheck.allowed}
                onClick={() => void handleDraftFallback()}
              >
                <Sparkles size={14} /> Draft Fallback
              </button>
            </div>

            {fallbackResult && (
              <div className="card">
                <div className="card-header">
                  <span className="card-title">
                    Fallback ({fallbackResult.partySide} · {fallbackResult.stance})
                  </span>
                  <span className={`pill ${fallbackResult.grounding.grounded ? 'grounded' : 'warning'}`}>
                    {fallbackResult.grounding.grounded ? 'Grounded' : 'Check anchor'}
                  </span>
                </div>
                <div className="quote-box">Target: “{fallbackResult.targetQuote}”</div>
                <div className="redline-box">{fallbackResult.proposedClause}</div>
                <div className="muted">
                  <strong>Rationale:</strong> {fallbackResult.rationale}
                </div>
                <div className="muted">
                  <strong>Margin comment:</strong> {fallbackResult.commentText}
                </div>
                <div className="actions-row">
                  <button
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    disabled={busy || !fallbackResult.grounding.grounded}
                    title={
                      fallbackResult.grounding.grounded
                        ? 'Insert fallback clause with Track Changes enabled'
                        : 'Disabled: target anchor could not be verified verbatim in the document'
                    }
                    onClick={() =>
                      void runAction(async () => {
                        const res = await bridge.applyTrackedEdit({
                          targetQuote: fallbackResult.targetQuote,
                          replacementText: fallbackResult.proposedClause,
                          commentText: fallbackResult.commentText,
                          trackChanges: true,
                        });
                        setStatusMessage({ tone: res.applied ? 'ok' : 'warn', text: res.message });
                      })
                    }
                  >
                    <FileEdit size={12} /> Insert Fallback (Tracked)
                  </button>
                  <button
                    className="ui-btn ui-btn-secondary ui-btn-sm"
                    disabled={busy || !fallbackResult.grounding.grounded}
                    title={
                      fallbackResult.grounding.grounded
                        ? 'Insert an anchored margin comment'
                        : 'Disabled: target anchor could not be verified verbatim in the document'
                    }
                    onClick={() =>
                      void runAction(async () => {
                        const res = await bridge.insertComment(
                          fallbackResult.targetQuote,
                          fallbackResult.commentText,
                        );
                        setStatusMessage({ tone: res.applied ? 'ok' : 'warn', text: res.message });
                      })
                    }
                  >
                    <MessageSquarePlus size={12} /> Comment Only
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {/* ── TAB 3: LOCAL MECHANICAL QA (DEFINED TERMS & CROSS-REFS) ──── */}
        {activeTab === 'qa' && (
          <>
            <div className="card">
              <div className="card-header">
                <span className="card-title">Check Defined Terms & Cross-Refs</span>
                <span className="pill ok">100% Local</span>
              </div>
              <span className="muted">
                Deterministic mechanical QA powered by <span className="mono">@counsel-os/documents</span>.
                Checks dangling section refs, missing exhibits, unused/undefined defined terms, capitalization drift, and open <span className="mono">[brackets]</span> — zero model calls.
              </span>
              <button
                className="ui-btn ui-btn-primary"
                disabled={busy}
                onClick={() => void handleRunMechanicalQa()}
              >
                <FileCheck2 size={14} /> Run Mechanical QA
              </button>
            </div>

            {qaResult && (
              <>
                <div className="card">
                  <div className="actions-row">
                    <span className="pill error">{qaResult.summary.error} Errors</span>
                    <span className="pill warning">{qaResult.summary.warning} Warnings</span>
                    <span className="pill info">{qaResult.summary.info} Info</span>
                    <span className="pill neutral">{qaResult.summary.brackets} Open Brackets</span>
                  </div>
                  {qaResult.findings.length === 0 && qaResult.brackets.length === 0 && (
                    <div className="banner ok">
                      <CheckCircle2 size={14} /> No mechanical cross-reference, defined-term, or bracket issues found.
                    </div>
                  )}
                </div>

                {qaResult.findings.map((f, idx) => (
                  <div className="card" key={`${f.type}-${idx}`}>
                    <div className="card-header">
                      <span className="card-title">{f.message}</span>
                      <span className={`pill ${f.severity}`}>{f.severity}</span>
                    </div>
                    <div className="muted">{f.detail}</div>
                    {f.locations.length > 0 && (
                      <div className="muted mono">Locations: {f.locations.join(', ')}</div>
                    )}
                    <div className="actions-row">
                      <button
                        className="ui-btn ui-btn-secondary ui-btn-sm"
                        disabled={busy || !f.anchorQuote}
                        title={
                          f.anchorQuote
                            ? 'Locate this QA passage in Word'
                            : 'No unique verbatim anchor available for this finding'
                        }
                        onClick={() =>
                          void runAction(async () => {
                            const loc = await bridge.locateText(f.anchorQuote ?? '');
                            setStatusMessage({ tone: loc.found ? 'info' : 'warn', text: loc.message });
                          })
                        }
                      >
                        <Search size={12} /> Locate
                      </button>
                      <button
                        className="ui-btn ui-btn-secondary ui-btn-sm"
                        disabled={busy || !f.anchorQuote}
                        title={
                          f.anchorQuote
                            ? 'Insert an anchored Word margin comment on the affected passage'
                            : 'No verbatim document anchor available for this finding'
                        }
                        onClick={() =>
                          void runAction(async () => {
                            const res = await bridge.insertComment(
                              f.anchorQuote ?? '',
                              `[Counsel OS QA · ${f.severity.toUpperCase()}] ${f.message}: ${f.detail}`,
                            );
                            setStatusMessage({ tone: res.applied ? 'ok' : 'warn', text: res.message });
                          })
                        }
                      >
                        <MessageSquarePlus size={12} /> Insert QA Comment
                      </button>
                    </div>
                  </div>
                ))}

                {qaResult.brackets.length > 0 && (
                  <div className="card">
                    <span className="card-title">Open Drafting Brackets ({qaResult.brackets.length})</span>
                    {qaResult.brackets.map((b, i) => (
                      <div className="plan-row" key={`${b.text}-${i}`}>
                        <div className="plan-row-top" style={{ justifyContent: 'space-between' }}>
                          <span className="mono" style={{ fontWeight: 600 }}>{b.text}</span>
                          <button
                            className="ui-btn ui-btn-secondary ui-btn-sm"
                            onClick={() =>
                              void runAction(async () => {
                                const loc = await bridge.locateText(b.text);
                                setStatusMessage({ tone: loc.found ? 'info' : 'warn', text: loc.message });
                              })
                            }
                          >
                            <Search size={11} /> Locate
                          </button>
                        </div>
                        <div className="muted">{b.context}</div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </>
        )}

        {/* ── TAB 4: ANONYMIZE (DETECT -> PREVIEW -> SIGN-OFF) ──────────── */}
        {activeTab === 'anonymize' && (
          <>
            <div className="card">
              <span className="card-title">Anonymize PII, Party Names & Dates</span>
              <span className="muted">
                Scans Word body paragraphs for emails, phone numbers, addresses, IDs, dates, and legal entities. Nothing changes in Word until you inspect and approve.
              </span>
              <div className="banner warn" role="note" data-testid="anonymize-safety-warning">
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  <strong>Not safe to share until tracked changes are accepted:</strong> applying with Track Changes ON keeps original names/PII in the file as tracked deletions. Scan covers <strong>full-document body paragraphs only</strong> (not headers, footers, comments, footnotes, text boxes, existing tracked changes, or document properties/metadata). Without AI model enhancement, personal names, project codenames, and short party references (e.g., “Acme shall pay”) are not detected automatically.
                </span>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={anonIncludeAmounts}
                  onChange={e => setAnonIncludeAmounts(e.target.checked)}
                />
                Also anonymize currency amounts
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={anonUseModel}
                  onChange={e => setAnonUseModel(e.target.checked)}
                />
                Enhance detection with active AI model (names & codenames)
              </label>
              <button
                className="ui-btn ui-btn-primary"
                disabled={busy || !selectedMatterId || (anonUseModel && !providerPolicyCheck.allowed)}
                onClick={() => void handleScanAnonymize()}
              >
                <EyeOff size={14} /> Preview Full-Document Anonymization Plan
              </button>
            </div>

            {anonPlan && (
              <div className="card">
                <div className="card-header">
                  <span className="card-title">Proposed Replacements ({anonItems.length})</span>
                  <span className="pill neutral">
                    {anonPlan.usedModel ? `Hybrid (${anonPlan.providerId})` : 'Local Deterministic'}
                  </span>
                </div>
                {anonPlan.warnings.length > 0 && (
                  <div className="banner warn">
                    <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>{anonPlan.warnings.join(' ')}</span>
                  </div>
                )}
                {anonItems.length === 0 ? (
                  <div className="muted">No sensitive entities detected in the current scope.</div>
                ) : (
                  <>
                    {anonItems.map(item => (
                      <div className="plan-row" key={item.id}>
                        <div className="plan-row-top">
                          <input
                            type="checkbox"
                            checked={item.approved}
                            onChange={e =>
                              setAnonItems(prev =>
                                prev.map(x => (x.id === item.id ? { ...x, approved: e.target.checked } : x)),
                              )
                            }
                          />
                          <span style={{ fontWeight: 600, flex: 1 }}>{item.original}</span>
                          <span className="pill neutral">{item.category}</span>
                          <span className="muted">{item.occurrences}×</span>
                        </div>
                        <input
                          className="ui-input mono"
                          value={item.replacement}
                          onChange={e =>
                            setAnonItems(prev =>
                              prev.map(x => (x.id === item.id ? { ...x, replacement: e.target.value } : x)),
                            )
                          }
                        />
                        <div className="muted">{item.sampleContext}</div>
                      </div>
                    ))}
                    <button
                      className="ui-btn ui-btn-primary"
                      disabled={busy || approvedAnonCount === 0}
                      onClick={() => void handleApplyAnonymize()}
                    >
                      <FileEdit size={14} /> Apply {approvedAnonCount} Approved Replacement(s) (Tracked)
                    </button>
                  </>
                )}
              </div>
            )}
          </>
        )}

        {/* ── TAB 5: FILL TEMPLATE (BRACKETS -> MATTER CONTEXT -> APPLY) ── */}
        {activeTab === 'fill' && (
          <>
            <div className="card">
              <span className="card-title">Fill Template Placeholders</span>
              <span className="muted">
                Scans <span className="mono">[bracketed]</span> placeholders and resolves them from the active matter (<span className="mono">matter.md</span>) and optional term sheet notes.
              </span>
              <div className="field">
                <label className="field-label" htmlFor="term-sheet-input">Term Sheet / Deal Notes (Optional)</label>
                <textarea
                  id="term-sheet-input"
                  className="ui-textarea"
                  value={fillTermSheet}
                  onChange={e => setFillTermSheet(e.target.value)}
                  placeholder="Paste term sheet bullets (e.g., Effective Date: January 15, 2027; Payment Terms: Net 30; Governing Law: Delaware)"
                />
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={fillUseModel}
                  onChange={e => setFillUseModel(e.target.checked)}
                />
                Use active AI model to match unresolved placeholders from matter context
              </label>
              <button
                className="ui-btn ui-btn-primary"
                disabled={busy || !selectedMatterId || (fillUseModel && !providerPolicyCheck.allowed)}
                onClick={() => void handleScanFillTemplate()}
              >
                <Sparkles size={14} /> Scan Full Document & Preview Fills
              </button>
            </div>

            {fillPlan && (
              <div className="card">
                <div className="card-header">
                  <span className="card-title">Placeholder Plan ({fillItems.length})</span>
                  <span className="pill ok">{fillPlan.resolvedCount} resolved</span>
                </div>
                {fillItems.length === 0 ? (
                  <div className="muted">No unresolved [bracketed] placeholders found in this scope.</div>
                ) : (
                  <>
                    {fillItems.map(item => (
                      <div className="plan-row" key={item.id}>
                        <div className="plan-row-top">
                          <input
                            type="checkbox"
                            checked={item.approved}
                            disabled={!(item.proposedValue ?? '').trim()}
                            onChange={e =>
                              setFillItems(prev =>
                                prev.map(x => (x.id === item.id ? { ...x, approved: e.target.checked } : x)),
                              )
                            }
                          />
                          <span className="mono" style={{ fontWeight: 600, flex: 1 }}>{item.placeholder}</span>
                          <span className={`pill ${item.status === 'resolved' ? 'ok' : 'warning'}`}>
                            {item.status}
                          </span>
                        </div>
                        <input
                          className="ui-input"
                          value={item.proposedValue ?? ''}
                          placeholder="Enter value to fill…"
                          onChange={e => {
                            const val = e.target.value;
                            setFillItems(prev =>
                              prev.map(x =>
                                x.id === item.id
                                  ? {
                                      ...x,
                                      proposedValue: val,
                                      status: val.trim() ? 'resolved' : 'unresolved',
                                      approved: Boolean(val.trim()),
                                    }
                                  : x,
                              ),
                            );
                          }}
                        />
                        <div className="muted">
                          {item.source ? `Source: ${item.source}` : item.reason ?? 'Missing from matter context — enter manually'}
                        </div>
                      </div>
                    ))}
                    <button
                      className="ui-btn ui-btn-primary"
                      disabled={busy || approvedFillCount === 0}
                      onClick={() => void handleApplyFillTemplate()}
                    >
                      <FileEdit size={14} /> Apply {approvedFillCount} Approved Fill(s) (Tracked)
                    </button>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
