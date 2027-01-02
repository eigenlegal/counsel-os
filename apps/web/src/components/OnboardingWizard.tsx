import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Building2,
  CheckCircle2,
  ExternalLink,
  FileText,
  Laptop,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import type {
  LiveModelsResult,
  MatterLocality,
  ProviderCapabilityReport,
  VendorModel,
} from '@counsel-os/contracts';
import { isLoopbackEndpointAttested, isLoopbackUrl } from './loopback';
import type { CounselClient } from '../client';
import { PlaybookImportFlow, type PlaybookProviderOption } from './PlaybookImportFlow';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Disclosure,
  RadioCard,
  RadioCardGroup,
  SelectField,
  Switch,
} from './ui/primitives';
import { buildPracticeMarkdown, PRACTICE_TEMPLATES, SIDE_CHOICES } from './practiceTemplates';

interface OnboardingWizardProps {
  client: CounselClient;
  probeReports: ProviderCapabilityReport[];
  attestedLoopbackUrls?: string[];
  providers?: PlaybookProviderOption[];
  defaultProviderId?: string | null;
  secretStorage: 'keychain' | 'libsecret' | 'file';
  hasLocalModel: boolean;
  existingPracticeText: string;
  existingPracticeVersion: string | null;
  onProviderConnected: (providerId: string, isLocal: boolean) => Promise<void>;
  onPracticeSaved: (content: string, version: string) => void;
  onMatterReady: (matterId: string, opts?: { openDocPath?: string; threadId?: string }) => Promise<void>;
  onSkip: () => void;
}

export const SIMPLE_CLOUD_PROVIDERS = [
  {
    prefix: 'openai',
    name: 'OpenAI',
    tagline: 'General-purpose contract review, analysis, and redlining.',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPlaceholder: 'sk-...',
    steps: [
      'Open platform.openai.com and sign in (or create an API account).',
      'Add a payment method under Billing and click "Create new secret key".',
      'Copy the key starting with sk- and paste it below.',
    ],
  },
  {
    prefix: 'anthropic',
    name: 'Anthropic',
    tagline: 'Nuanced legal reasoning, prose drafting, and surgical markups.',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyPlaceholder: 'sk-ant-...',
    steps: [
      'Open console.anthropic.com and sign in to your API Console.',
      'Add credits under Plans & Billing and click "Create Key".',
      'Copy the key starting with sk-ant- and paste it below.',
    ],
  },
  {
    prefix: 'google',
    name: 'Google Gemini',
    tagline: 'Large context windows for extensive closing sets and data rooms.',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyPlaceholder: 'AIza...',
    steps: [
      'Open aistudio.google.com and sign in with your Google account.',
      'Click "Create API key" (free tier available for testing).',
      'Copy the key starting with AIza and paste it below.',
    ],
  },
] as const;

export const CUSTOM_MODEL_SENTINEL = '__custom__';

export function resolveOnboardingModelOptions(
  live: LiveModelsResult | null | undefined,
  report: ProviderCapabilityReport | null | undefined,
): VendorModel[] {
  if (live && live.models.length > 0) return live.models;
  return report?.models ?? [];
}

export function resolveOnboardingCloudModel(selectValue: string, customModel: string): string {
  return selectValue === CUSTOM_MODEL_SENTINEL ? customModel.trim() : selectValue.trim();
}

const ALLOWED_DROP_EXTS = new Set(['.docx', '.pdf', '.md', '.txt']);

export function OnboardingWizard({
  client,
  probeReports,
  attestedLoopbackUrls = [],
  providers = [],
  defaultProviderId = null,
  secretStorage,
  hasLocalModel,
  existingPracticeText,
  existingPracticeVersion,
  onProviderConnected,
  onPracticeSaved,
  onMatterReady,
  onSkip,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  // Local AI detection (strictly local chat models — never `-cloud` or embeddings, C2)
  const detectedLocal = useMemo(
    () => probeReports.find(r => r.locality === 'local' && r.configured && r.models.length > 0) ?? null,
    [probeReports],
  );
  const [selectedLocalModel, setSelectedLocalModel] = useState<string>('');
  useEffect(() => {
    if (detectedLocal && !selectedLocalModel && detectedLocal.models[0]) {
      setSelectedLocalModel(detectedLocal.models[0].id);
    }
  }, [detectedLocal, selectedLocalModel]);

  // Step 1: Cloud & Enterprise state (errors scoped to their own panel!)
  const [chosenCloud, setChosenCloud] = useState<'openai' | 'anthropic' | 'google'>('openai');
  const [apiKey, setApiKey] = useState('');
  const [cloudModelSelect, setCloudModelSelect] = useState<string>('');
  const [customCloudModel, setCustomCloudModel] = useState<string>('');
  const [liveModelsByVendor, setLiveModelsByVendor] = useState<Record<string, LiveModelsResult>>({});
  const [loadingCloudModels, setLoadingCloudModels] = useState(false);
  const [verifiedKeySignature, setVerifiedKeySignature] = useState<string>('');
  const [connecting, setConnecting] = useState(false);
  const [localError, setLocalError] = useState('');
  const [cloudError, setCloudError] = useState('');
  const [entError, setEntError] = useState('');
  const [connectedSummary, setConnectedSummary] = useState('');
  const [connectedLocalInWizard, setConnectedLocalInWizard] = useState(false);

  // Enterprise / Advanced inside Disclosure
  const [entVendor, setEntVendor] = useState<'azure' | 'bedrock' | 'vertex' | 'openai-compatible'>('azure');
  const [entModel, setEntModel] = useState('');
  const [entKey, setEntKey] = useState('');
  const [entBaseUrl, setEntBaseUrl] = useState('');
  const [entResource, setEntResource] = useState('');
  const [entRegion, setEntRegion] = useState('us-east-1');
  const [entAccessKey, setEntAccessKey] = useState('');
  const [entSecretKey, setEntSecretKey] = useState('');
  const [entProject, setEntProject] = useState('');
  const [entAttestLocalOnly, setEntAttestLocalOnly] = useState(false);
  const [entAttestTouched, setEntAttestTouched] = useState(false);

  // Step 2: Practice profile
  const [step2Mode, setStep2Mode] = useState<'templates' | 'redlines'>('templates');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('in-house-commercial');
  const [roleText, setRoleText] = useState('');
  const [sideChoice, setSideChoice] = useState<string>('Customer / Buyer');
  const [toneText, setToneText] = useState('');
  const [savingPractice, setSavingPractice] = useState(false);
  const [step2Error, setStep2Error] = useState('');
  const [confirmOverwritePractice, setConfirmOverwritePractice] = useState(false);

  // Step 3: First matter
  const canUseLocalOnly = hasLocalModel || connectedLocalInWizard;
  const [firstMatterLocalOnly, setFirstMatterLocalOnly] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [creatingMatter, setCreatingMatter] = useState(false);
  const [step3Error, setStep3Error] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Move focus cleanly to step heading on step transitions for keyboard/screen-reader accessibility.
  useEffect(() => {
    headingRef.current?.focus();
  }, [step]);

  const activeCloud = SIMPLE_CLOUD_PROVIDERS.find(p => p.prefix === chosenCloud)!;
  const activeCloudReport = useMemo(
    () => probeReports.find(r => r.vendor === chosenCloud) ?? null,
    [probeReports, chosenCloud],
  );
  const activeCloudLive = liveModelsByVendor[chosenCloud] ?? null;
  const cloudModelOptions: VendorModel[] = useMemo(
    () => resolveOnboardingModelOptions(activeCloudLive, activeCloudReport),
    [activeCloudLive, activeCloudReport],
  );

  const effectiveCloudModel = resolveOnboardingCloudModel(cloudModelSelect, customCloudModel);

  // Keep selected model in sync with available models when switching vendors or after loading live models.
  useEffect(() => {
    if (cloudModelSelect === CUSTOM_MODEL_SENTINEL) return;
    if (cloudModelSelect && cloudModelOptions.some(m => m.id === cloudModelSelect)) return;
    if (cloudModelOptions[0]) {
      setCloudModelSelect(cloudModelOptions[0].id);
    } else {
      setCloudModelSelect(CUSTOM_MODEL_SENTINEL);
    }
  }, [chosenCloud, cloudModelOptions, cloudModelSelect]);

  const activeTemplate = PRACTICE_TEMPLATES.find(t => t.id === selectedTemplateId) ?? PRACTICE_TEMPLATES[0]!;

  const storageDescription =
    secretStorage === 'keychain'
      ? 'Stored encrypted in your Mac Keychain.'
      : secretStorage === 'libsecret'
        ? 'Stored securely in your system keyring.'
        : 'Stored in a local owner-only (0600) secrets file on your computer.';

  const practiceAlreadyCustomized =
    existingPracticeText.trim().length > 160 && !existingPracticeText.includes('Describe your role, organization');

  async function handleConnectLocalOneClick() {
    if (!detectedLocal) return;
    const modelId = selectedLocalModel || detectedLocal.models[0]?.id;
    if (!modelId) return;
    setConnecting(true);
    setLocalError('');
    try {
      const fullId = `${detectedLocal.vendor}/${modelId}`;
      const baseURL = detectedLocal.baseURL;
      await client.call('providers.test', { id: fullId, ...(baseURL ? { baseURL } : {}) });
      const res = await client.call<{ id: string }>('providers.configure', {
        id: fullId,
        ...(baseURL ? { baseURL } : {}),
        makeDefault: true,
      });
      setConnectedLocalInWizard(true);
      setFirstMatterLocalOnly(true);
      setConnectedSummary(`${detectedLocal.name} · ${modelId}`);
      await onProviderConnected(res.id, true);
      setStep(2);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  }

  async function handleLoadCloudModels() {
    const trimmedKey = apiKey.trim();
    if (!trimmedKey && !activeCloudReport?.configured) {
      setCloudError(`Paste your ${activeCloud.name} API key first to load live models.`);
      return;
    }
    setLoadingCloudModels(true);
    setCloudError('');
    try {
      const res = await client.call<LiveModelsResult>('providers.listModels', {
        vendor: activeCloud.prefix,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      });
      setLiveModelsByVendor(prev => ({ ...prev, [activeCloud.prefix]: res }));
      if (res.authError) {
        setCloudError(res.warning ?? `${activeCloud.name} rejected this API key.`);
        return;
      }
      if (res.source === 'live') {
        setVerifiedKeySignature(`${activeCloud.prefix}:${trimmedKey}`);
      }
      if (res.models.length > 0 && cloudModelSelect !== CUSTOM_MODEL_SENTINEL) {
        if (!res.models.some(m => m.id === cloudModelSelect)) {
          setCloudModelSelect(res.models[0]!.id);
        }
      }
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingCloudModels(false);
    }
  }

  async function handleConnectCloud(e: React.FormEvent) {
    e.preventDefault();
    const trimmedKey = apiKey.trim();
    if (!trimmedKey && !activeCloudReport?.configured) {
      setCloudError(`Paste your ${activeCloud.name} API key to continue.`);
      return;
    }
    if (!effectiveCloudModel) {
      setCloudError('Choose a model or enter a custom model ID to continue.');
      return;
    }
    setConnecting(true);
    setCloudError('');
    const fullId = `${activeCloud.prefix}/${effectiveCloudModel}`;
    const sig = `${activeCloud.prefix}:${trimmedKey}`;
    try {
      if (verifiedKeySignature !== sig) {
        await client.call('providers.test', {
          id: fullId,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        });
      }
      const res = await client.call<{ id: string }>('providers.configure', {
        id: fullId,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        makeDefault: true,
      });
      setApiKey('');
      setVerifiedKeySignature('');
      setConnectedSummary(`${activeCloud.name} · ${effectiveCloudModel}`);
      await onProviderConnected(res.id, false);
      setStep(2);
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  }

  async function handleConnectEnterprise(e: React.FormEvent) {
    e.preventDefault();
    setConnecting(true);
    setEntError('');
    const fullId = `${entVendor}/${entModel.trim()}`;
    const extra: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    let topLevelKey: string | undefined;

    if (entVendor === 'azure') {
      if (entResource.trim()) extra['resourceName'] = entResource.trim();
      // Store Azure API key once (no duplicate apiKey + secrets.apiKey).
      if (entKey.trim()) secrets['apiKey'] = entKey.trim();
    } else if (entVendor === 'bedrock') {
      if (entRegion.trim()) extra['region'] = entRegion.trim();
      if (entAccessKey.trim()) secrets['accessKeyId'] = entAccessKey.trim();
      if (entSecretKey.trim()) secrets['secretAccessKey'] = entSecretKey.trim();
    } else if (entVendor === 'vertex') {
      if (entProject.trim()) extra['project'] = entProject.trim();
    } else if (entVendor === 'openai-compatible') {
      if (entKey.trim()) topLevelKey = entKey.trim();
    }

    const isLoopbackEntGateway =
      entVendor === 'openai-compatible' && Boolean(entBaseUrl.trim()) && isLoopbackUrl(entBaseUrl.trim());
    const sendEntAttest = isLoopbackEntGateway && (entAttestTouched || entAttestLocalOnly);

    try {
      const testRes = await client.call<{
        verified: boolean;
        mode: string;
        locality: string;
        localityReason?: string;
      }>('providers.test', {
        id: fullId,
        ...(topLevelKey ? { apiKey: topLevelKey } : {}),
        ...(entBaseUrl.trim() ? { baseURL: entBaseUrl.trim() } : {}),
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        ...(sendEntAttest ? { attestLocalOnly: entAttestLocalOnly } : {}),
      });
      const res = await client.call<{ id: string; locality: string; localityReason?: string }>('providers.configure', {
        id: fullId,
        ...(topLevelKey ? { apiKey: topLevelKey } : {}),
        ...(entBaseUrl.trim() ? { baseURL: entBaseUrl.trim() } : {}),
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        ...(sendEntAttest ? { attestLocalOnly: entAttestLocalOnly } : {}),
        makeDefault: true,
      });
      setEntAttestTouched(false);
      const isLoc = res.locality === 'local';
      if (isLoc) {
        setConnectedLocalInWizard(true);
        setFirstMatterLocalOnly(true);
      }
      const reasonNote = res.localityReason ?? testRes.localityReason;
      setConnectedSummary(
        `${testRes.verified ? res.id : `${res.id} (saved, not live-verified)`}${reasonNote ? ` — ${reasonNote}` : ''}`,
      );
      await onProviderConnected(res.id, isLoc);
      setStep(2);
    } catch (err) {
      setEntError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  }

  async function savePracticeTemplateNow() {
    setSavingPractice(true);
    setStep2Error('');
    try {
      const content = buildPracticeMarkdown({
        template: activeTemplate,
        role: roleText,
        side: sideChoice,
        tone: toneText,
      });
      // Never bypass optimistic-lock 409 conflicts silently (C1).
      const saved = await client.savePractice(content, existingPracticeVersion);
      onPracticeSaved(content, saved.version);
      setStep(3);
    } catch (err) {
      setStep2Error(
        err instanceof Error
          ? err.message
          : 'Your Practice changed on disk while you were in setup. Click "Keep existing Your Practice" to preserve your file.',
      );
    } finally {
      setSavingPractice(false);
    }
  }

  async function handleExploreDemoWithoutKey() {
    if (creatingMatter) return;
    setCreatingMatter(true);
    setLocalError('');
    setCloudError('');
    try {
      const res = await client.call<{
        matter: { id: string };
        thread: { id: string };
        samplePath: string;
      }>('matters.createSample', { withDemoReview: true });
      await onMatterReady(res.matter.id, { openDocPath: res.samplePath, threadId: res.thread.id });
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingMatter(false);
    }
  }

  async function handleFirstUpload(files: FileList | null) {
    if (!files || files.length === 0 || creatingMatter) return;
    const validFiles = Array.from(files).filter(f => {
      const dot = f.name.lastIndexOf('.');
      const ext = dot >= 0 ? f.name.slice(dot).toLowerCase() : '';
      return ALLOWED_DROP_EXTS.has(ext);
    });
    if (validFiles.length === 0) {
      setStep3Error('Please choose a Word (.docx), PDF (.pdf), Markdown (.md), or text (.txt) file.');
      return;
    }

    setCreatingMatter(true);
    setStep3Error('');
    try {
      const first = validFiles[0]!;
      const title = first.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'New Matter';
      const locality: MatterLocality = canUseLocalOnly && firstMatterLocalOnly ? 'local_only' : 'standard';
      const created = await client.call<{ id: string }>('matters.create', { title, locality });
      let lastPath: string | undefined;
      for (const f of validFiles) {
        const up = await client.uploadFile(created.id, f);
        lastPath = up.path;
      }
      await onMatterReady(created.id, { openDocPath: lastPath });
    } catch (err) {
      setStep3Error(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingMatter(false);
    }
  }

  async function handleStartSampleNda() {
    if (creatingMatter) return;
    setCreatingMatter(true);
    setStep3Error('');
    try {
      const res = await client.call<{
        matter: { id: string };
        thread: { id: string };
        samplePath: string;
      }>('matters.createSample', {
        locality: canUseLocalOnly && firstMatterLocalOnly ? 'local_only' : 'standard',
        withDemoReview: true,
      });
      await onMatterReady(res.matter.id, { openDocPath: res.samplePath, threadId: res.thread.id });
    } catch (err) {
      setStep3Error(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingMatter(false);
    }
  }

  const cloudSetupBody = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <RadioCardGroup
        value={chosenCloud}
        onValueChange={v => {
          setChosenCloud(v as 'openai' | 'anthropic' | 'google');
          setCloudModelSelect('');
          setCustomCloudModel('');
          setCloudError('');
        }}
        aria-label="Choose a cloud AI provider"
        className="onboard-grid-3"
      >
        {SIMPLE_CLOUD_PROVIDERS.map(p => (
          <RadioCard key={p.prefix} value={p.prefix} className="onboard-provider-card">
            <div className="onboard-card-title-row">
              <strong>{p.name}</strong>
            </div>
            <p className="muted" style={{ margin: '6px 0 0', lineHeight: 1.45 }}>
              {p.tagline}
            </p>
          </RadioCard>
        ))}
      </RadioCardGroup>

      <Card className="onboard-key-panel">
        <form onSubmit={handleConnectCloud} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="onboard-key-header">
            <div>
              <strong>Connect {activeCloud.name}</strong>
              <div className="muted" style={{ marginTop: 3 }}>
                API keys are separate from a ChatGPT Plus or Claude Pro subscription and bill only for what you use.{' '}
                {storageDescription}
              </div>
            </div>
            <a className="ui-ext-link" href={activeCloud.keyUrl} target="_blank" rel="noreferrer">
              Get API Key <ExternalLink size={13} />
            </a>
          </div>

          <ol className="onboard-mini-steps">
            {activeCloud.steps.map((s, idx) => (
              <li key={idx}>{s}</li>
            ))}
          </ol>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label htmlFor="onboard-cloud-key" className="ui-label">
              {activeCloud.name} API Key
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                id="onboard-cloud-key"
                className="ui-input"
                style={{ flex: 1 }}
                type="password"
                placeholder={
                  activeCloudReport?.configured
                    ? `Saved key detected (or paste a new ${activeCloud.name} key)`
                    : `Paste your ${activeCloud.name} API key (${activeCloud.keyPlaceholder})`
                }
                value={apiKey}
                onChange={e => setApiKey(e.target.value)}
              />
              <Button
                variant="secondary"
                disabled={loadingCloudModels || (!apiKey.trim() && !activeCloudReport?.configured)}
                onClick={() => void handleLoadCloudModels()}
              >
                <RefreshCw size={13} className={loadingCloudModels ? 'spin' : undefined} />
                {loadingCloudModels ? 'Loading…' : 'Load Models'}
              </Button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <label className="ui-label">Model</label>
              {activeCloudLive ? (
                <Badge tone={activeCloudLive.source === 'live' ? 'local' : 'neutral'}>
                  {activeCloudLive.source === 'live'
                    ? `Live · ${activeCloudLive.models.length} models`
                    : 'Fallback list'}
                </Badge>
              ) : (
                <span className="muted" style={{ fontSize: 11.5 }}>
                  Click &ldquo;Load Models&rdquo; after pasting your key, or enter any model ID
                </span>
              )}
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <SelectField
                aria-label="Choose model"
                value={cloudModelSelect}
                onValueChange={v => {
                  setCloudModelSelect(v);
                  setCloudError('');
                }}
                options={[
                  ...cloudModelOptions.map(m => ({ value: m.id, label: m.id })),
                  { value: CUSTOM_MODEL_SENTINEL, label: 'Custom model ID…' },
                ]}
              />

              {cloudModelSelect === CUSTOM_MODEL_SENTINEL && (
                <input
                  aria-label="Custom model ID"
                  className="ui-input"
                  style={{ flex: 1, minWidth: 180 }}
                  placeholder="Enter exact model ID"
                  value={customCloudModel}
                  onChange={e => setCustomCloudModel(e.target.value)}
                />
              )}

              <Button
                variant="primary"
                size="lg"
                type="submit"
                disabled={
                  connecting ||
                  !effectiveCloudModel ||
                  (!apiKey.trim() && !activeCloudReport?.configured)
                }
              >
                {connecting ? 'Connecting…' : 'Verify & Connect'}
                <ArrowRight size={15} />
              </Button>
            </div>

            {activeCloudLive?.warning && !activeCloudLive.authError && (
              <div className="muted" style={{ fontSize: 12 }}>
                {activeCloudLive.warning}
              </div>
            )}
          </div>

          {cloudError && (
            <div className="onboard-error" role="alert">
              {cloudError}
            </div>
          )}
        </form>
      </Card>
    </div>
  );

  return (
    <div className="onboard-backdrop">
      <div className="onboard-shell">
        <div className="onboard-header">
          <div>
            <h1 ref={headingRef} tabIndex={-1} className="onboard-title">
              {step === 1 && 'Connect your AI assistant'}
              {step === 2 && 'Tailor to your practice'}
              {step === 3 && 'Open your first matter'}
            </h1>
          </div>

          <ol className="onboard-steps" aria-label="Setup steps">
            {[
              { n: 1, label: 'AI Model' },
              { n: 2, label: 'Your Practice' },
              { n: 3, label: 'First Matter' },
            ].map(item => (
              <li
                key={item.n}
                aria-current={step === item.n ? 'step' : undefined}
                className={`onboard-step ${step === item.n ? 'is-current' : step > item.n ? 'is-done' : ''}`}
              >
                <span className="onboard-step-num" aria-hidden="true">
                  {step > item.n ? <CheckCircle2 size={14} /> : item.n}
                </span>
                <span>{item.label}</span>
              </li>
            ))}
          </ol>
        </div>

        {step === 1 && (
          <div className="onboard-body">
            <p className="onboard-lead">
              Your documents stay as ordinary Word and Markdown files on your computer. Connect an AI model below, or explore a sample redlined NDA right away with no API key required.
            </p>

            {/* Zero-friction sample preview card so non-technical lawyers can see value immediately (H9) */}
            <Card tone="subtle" className="onboard-demo-strip">
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div className="onboard-local-icon">
                  <BookOpen size={17} strokeWidth={1.75} />
                </div>
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>Want to see Counsel OS first?</div>
                  <div className="muted">
                    Open a prepared Mutual NDA review with tracked Word redlines in Document Studio — no API key needed.
                  </div>
                </div>
              </div>
              <Button variant="secondary" disabled={creatingMatter} onClick={() => void handleExploreDemoWithoutKey()}>
                <FileText size={14} />
                {creatingMatter ? 'Opening…' : 'Explore Sample NDA'}
              </Button>
            </Card>

            {detectedLocal && (
              <Card tone="forest" className="onboard-local-hero">
                <div className="onboard-local-meta">
                  <div className="onboard-local-icon">
                    <Laptop size={18} strokeWidth={1.75} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <div className="onboard-card-title-row">
                      <strong>Private AI ready on this computer</strong>
                      <Badge tone="local" dot>Local Model</Badge>
                    </div>
                    <p className="muted" style={{ margin: '4px 0 0' }}>
                      The AI model runs locally on this computer via {detectedLocal.name} ({detectedLocal.models.length}{' '}
                      local chat {detectedLocal.models.length === 1 ? 'model' : 'models'}).
                    </p>
                    {detectedLocal.models.length > 1 && (
                      <div style={{ marginTop: 10, maxWidth: 280 }}>
                        <SelectField
                          aria-label="Choose local model"
                          value={selectedLocalModel}
                          onValueChange={setSelectedLocalModel}
                          options={detectedLocal.models.map(m => ({ value: m.id, label: m.label ?? m.id }))}
                        />
                      </div>
                    )}
                    {localError && (
                      <div className="onboard-error" role="alert" style={{ marginTop: 10 }}>
                        {localError}
                      </div>
                    )}
                  </div>
                </div>
                <Button
                  variant="primary"
                  size="lg"
                  disabled={connecting}
                  onClick={() => void handleConnectLocalOneClick()}
                >
                  {connecting ? 'Connecting…' : 'Use Local AI'}
                  <ArrowRight size={15} />
                </Button>
              </Card>
            )}

            {/* If local AI is already running, tuck cloud setup into a Disclosure so there is ONE clear primary CTA */}
            {detectedLocal ? (
              <Disclosure
                title="Or connect a cloud model (OpenAI, Anthropic, Google)"
                subtitle="Connect a cloud provider and choose any available model for standard matters"
              >
                {cloudSetupBody}
              </Disclosure>
            ) : (
              cloudSetupBody
            )}

            <Disclosure
              title="Firm IT & Enterprise Cloud Accounts"
              subtitle="Azure OpenAI, Amazon Bedrock, Google Vertex AI, or a firm-hosted gateway"
            >
              <form onSubmit={handleConnectEnterprise} className="onboard-ent-form">
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <SelectField
                    aria-label="Enterprise provider"
                    value={entVendor}
                    onValueChange={v => {
                      setEntVendor(v as typeof entVendor);
                      setEntModel('');
                      setEntAttestLocalOnly(false);
                      setEntError('');
                    }}
                    options={[
                      { value: 'azure', label: 'Azure OpenAI' },
                      { value: 'bedrock', label: 'Amazon Bedrock' },
                      { value: 'vertex', label: 'Google Vertex AI' },
                      { value: 'openai-compatible', label: 'Private OpenAI-Compatible Gateway' },
                    ]}
                  />
                  <input
                    aria-label="Deployment or model ID"
                    className="ui-input"
                    style={{ flex: 1 }}
                    placeholder="Enter deployment or model ID"
                    value={entModel}
                    onChange={e => setEntModel(e.target.value)}
                  />
                </div>

                {entVendor === 'azure' && (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      aria-label="Azure Resource Name"
                      className="ui-input"
                      style={{ flex: 1 }}
                      placeholder="Azure Resource Name"
                      value={entResource}
                      onChange={e => setEntResource(e.target.value)}
                    />
                    <input
                      aria-label="Azure OpenAI API Key"
                      className="ui-input"
                      style={{ flex: 1 }}
                      type="password"
                      placeholder="Azure OpenAI API Key"
                      value={entKey}
                      onChange={e => setEntKey(e.target.value)}
                    />
                  </div>
                )}

                {entVendor === 'bedrock' && (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      aria-label="AWS Region"
                      className="ui-input"
                      placeholder="AWS Region (e.g. us-east-1)"
                      value={entRegion}
                      onChange={e => setEntRegion(e.target.value)}
                    />
                    <input
                      aria-label="AWS Access Key ID"
                      className="ui-input"
                      style={{ flex: 1 }}
                      placeholder="AWS Access Key ID"
                      value={entAccessKey}
                      onChange={e => setEntAccessKey(e.target.value)}
                    />
                    <input
                      aria-label="AWS Secret Access Key"
                      className="ui-input"
                      style={{ flex: 1 }}
                      type="password"
                      placeholder="AWS Secret Access Key"
                      value={entSecretKey}
                      onChange={e => setEntSecretKey(e.target.value)}
                    />
                  </div>
                )}

                {entVendor === 'vertex' && (
                  <input
                    aria-label="Google Cloud Project ID"
                    className="ui-input"
                    placeholder="Google Cloud Project ID"
                    value={entProject}
                    onChange={e => setEntProject(e.target.value)}
                  />
                )}

                {entVendor === 'openai-compatible' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        aria-label="Gateway Base URL"
                        className="ui-input"
                        style={{ flex: 1 }}
                        placeholder="Gateway Base URL (https://... or http://127.0.0.1:...)"
                        value={entBaseUrl}
                        onChange={e => {
                          const nextUrl = e.target.value;
                          setEntBaseUrl(nextUrl);
                          setEntAttestLocalOnly(
                            isLoopbackEndpointAttested(entVendor, nextUrl, attestedLoopbackUrls),
                          );
                          setEntAttestTouched(false);
                        }}
                      />
                      <input
                        aria-label="Gateway API Key"
                        className="ui-input"
                        style={{ flex: 1 }}
                        type="password"
                        placeholder="API Key (optional for loopback)"
                        value={entKey}
                        onChange={e => setEntKey(e.target.value)}
                      />
                    </div>
                    {entBaseUrl.trim() && isLoopbackUrl(entBaseUrl.trim()) && (
                      <label
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: 8,
                          padding: '8px 10px',
                          borderRadius: 8,
                          border: '1px solid var(--border)',
                          fontSize: 12.5,
                          cursor: 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          aria-label="Attest local-only loopback gateway"
                          checked={entAttestLocalOnly}
                          onChange={e => {
                            setEntAttestLocalOnly(e.target.checked);
                            setEntAttestTouched(true);
                          }}
                          style={{ marginTop: 2 }}
                        />
                        <span>
                          <strong>Attest this local endpoint stays on this computer</strong> (allow for{' '}
                          <em>Local Only</em> matters)
                          <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>
                            Stored on this computer only (never inside vault files). Check only if this
                            loopback gateway runs models locally without forwarding to cloud APIs.
                          </div>
                        </span>
                      </label>
                    )}
                  </div>
                )}

                {entError && (
                  <div className="onboard-error" role="alert">
                    {entError}
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <Button variant="primary" type="submit" disabled={connecting || !entModel.trim()}>
                    <Building2 size={14} />
                    Save Enterprise Account
                  </Button>
                </div>
              </form>
            </Disclosure>

            <div className="onboard-footer">
              <div className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <ShieldCheck size={14} />
                Sensitive matters can be locked to local models at any time.
              </div>
              <Button variant="ghost" size="sm" onClick={onSkip}>
                Skip setup for now
              </Button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="onboard-body">
            {connectedSummary && (
              <div className="onboard-connected-pill">
                <CheckCircle2 size={15} />
                Connected to <strong>{connectedSummary}</strong>
              </div>
            )}

            <p className="onboard-lead">
              {practiceAlreadyCustomized
                ? 'You already have a customized Your Practice document. You can keep it as-is, import standards from past Word redlines, or choose a starter template below.'
                : 'Choose a starting profile — or drop 5–10 past redlined Word agreements to auto-extract your Green / Yellow / Red standards.'}
            </p>

            {step2Mode === 'redlines' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div>
                  <Button variant="ghost" size="sm" onClick={() => setStep2Mode('templates')}>
                    <ArrowLeft size={14} /> Back to Starter Templates
                  </Button>
                </div>
                <PlaybookImportFlow
                  client={client}
                  providers={providers}
                  defaultProviderId={defaultProviderId}
                  compact
                  onClose={() => setStep2Mode('templates')}
                  onApproved={async () => {
                    const latest = await client.getPractice();
                    onPracticeSaved(latest.content, latest.version ?? '');
                    setStep(3);
                  }}
                />
              </div>
            ) : (
              <>
                <Card
                  tone="forest"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <Sparkles size={14} /> Build from 5–10 past Word redlines (.docx)
                    </div>
                    <div className="muted" style={{ fontSize: 12.5 }}>
                      Drop past negotiated contracts to extract your real Green / Yellow / Red fallback positions into a Review Slip.
                    </div>
                  </div>
                  <Button variant="primary" size="sm" onClick={() => setStep2Mode('redlines')}>
                    Import Past Redlines <ArrowRight size={14} />
                  </Button>
                </Card>

                <RadioCardGroup
                  value={selectedTemplateId}
                  onValueChange={v => {
                    setSelectedTemplateId(v);
                    const tpl = PRACTICE_TEMPLATES.find(t => t.id === v);
                    if (tpl) setSideChoice(tpl.defaultSide);
                  }}
                  aria-label="Choose a practice profile"
                  className="onboard-grid-2"
                >
                  {PRACTICE_TEMPLATES.map(tpl => (
                    <RadioCard key={tpl.id} value={tpl.id} className="onboard-template-card">
                      <strong>{tpl.title}</strong>
                      <div className="muted" style={{ marginTop: 4 }}>{tpl.subtitle}</div>
                    </RadioCard>
                  ))}
                </RadioCardGroup>

                <Card tone="subtle" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>Optional quick customization</div>
                  <div className="ui-field">
                    <label htmlFor="onboard-role" className="ui-label">
                      Your role &amp; organization
                    </label>
                    <input
                      id="onboard-role"
                      className="ui-input"
                      placeholder={activeTemplate.defaultRole}
                      value={roleText}
                      onChange={e => setRoleText(e.target.value)}
                    />
                  </div>
                  <div className="ui-field">
                    <label className="ui-label">Which side do you usually represent?</label>
                    <SelectField
                      aria-label="Which side do you usually represent"
                      value={sideChoice}
                      onValueChange={setSideChoice}
                      options={SIDE_CHOICES.map(s => ({ value: s, label: s }))}
                    />
                  </div>
                  <div className="ui-field">
                    <label htmlFor="onboard-tone" className="ui-label">
                      Drafting tone
                    </label>
                    <input
                      id="onboard-tone"
                      className="ui-input"
                      placeholder="e.g. concise, commercial, formal, executive-ready"
                      value={toneText}
                      onChange={e => setToneText(e.target.value)}
                    />
                  </div>
                </Card>

                {step2Error && (
                  <div className="onboard-error" role="alert">
                    {step2Error}
                  </div>
                )}

                <div className="onboard-footer">
                  <Button variant="ghost" onClick={() => setStep(1)}>
                    <ArrowLeft size={14} /> Back
                  </Button>
                  <div style={{ display: 'flex', gap: 10 }}>
                    {practiceAlreadyCustomized ? (
                      <>
                        <Button variant="secondary" disabled={savingPractice} onClick={() => setConfirmOverwritePractice(true)}>
                          Replace with Template…
                        </Button>
                        <Button variant="primary" size="lg" onClick={() => setStep(3)}>
                          Keep Existing Your Practice
                          <ArrowRight size={15} />
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button variant="ghost" onClick={() => setStep(3)}>
                          Skip for now
                        </Button>
                        <Button
                          variant="primary"
                          size="lg"
                          disabled={savingPractice}
                          onClick={() => void savePracticeTemplateNow()}
                        >
                          {savingPractice ? 'Saving…' : 'Save Practice & Continue'}
                          <ArrowRight size={15} />
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              </>
            )}

            <ConfirmDialog
              open={confirmOverwritePractice}
              onOpenChange={setConfirmOverwritePractice}
              title="Replace your existing Practice document?"
              description="This will replace practice/practice.md with the selected starter template. Your previous notes will be overwritten."
              confirmLabel="Replace Your Practice"
              confirmVariant="danger"
              onConfirm={savePracticeTemplateNow}
            />
          </div>
        )}

        {step === 3 && (
          <div className="onboard-body">
            <p className="onboard-lead">
              Start with a real contract from your computer, or explore Counsel OS right away with a built-in sample Mutual NDA.
            </p>

            {/* Privacy switch ABOVE the two cards it governs (Fable UX fix + H5 local-only guard) */}
            <Card tone="subtle" className="onboard-privacy-row">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Lock size={16} strokeWidth={1.75} />
                <div>
                  <label htmlFor="onboard-local-only" style={{ fontSize: 13.5, fontWeight: 600, display: 'block' }}>
                    Keep this matter strictly on my computer (Local Only)
                  </label>
                  <div className="muted">
                    {canUseLocalOnly
                      ? 'Blocks all cloud AI models and external connectors for this matter.'
                      : 'Requires a local AI model on this computer (such as Ollama). Go back to Step 1 to add one.'}
                  </div>
                </div>
              </div>
              <Switch
                id="onboard-local-only"
                checked={canUseLocalOnly && firstMatterLocalOnly}
                disabled={!canUseLocalOnly}
                onCheckedChange={setFirstMatterLocalOnly}
                aria-label="Keep this matter strictly on my computer"
              />
            </Card>

            <div className="onboard-grid-2">
              <Card
                className={`onboard-drop-card ${dragOver ? 'is-dragover' : ''}`}
                onDragOver={e => {
                  e.preventDefault();
                  if (!creatingMatter) setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={e => {
                  e.preventDefault();
                  setDragOver(false);
                  if (!creatingMatter) void handleFirstUpload(e.dataTransfer.files);
                }}
              >
                <div className="onboard-drop-top">
                  <div className="onboard-drop-icon">
                    <Upload size={22} strokeWidth={1.6} />
                  </div>
                  <strong>Drop a Word (.docx) or PDF contract</strong>
                  <p className="muted" style={{ margin: '6px 0 0', textAlign: 'center' }}>
                    Counsel OS never overwrites your original file. Redlines are saved as new dated copies.
                  </p>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".docx,.pdf,.md,.txt"
                  style={{ display: 'none' }}
                  onChange={e => {
                    void handleFirstUpload(e.target.files);
                    e.target.value = '';
                  }}
                />
                <Button
                  variant="primary"
                  disabled={creatingMatter}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FileText size={14} />
                  {creatingMatter ? 'Creating Matter…' : 'Choose Document…'}
                </Button>
              </Card>

              <Card tone="subtle" className="onboard-sample-card">
                <div className="onboard-drop-top">
                  <div className="onboard-drop-icon">
                    <BookOpen size={22} strokeWidth={1.6} />
                  </div>
                  <strong>Open a Sample Mutual NDA</strong>
                  <p className="muted" style={{ margin: '6px 0 0', textAlign: 'center' }}>
                    Inspect a realistic Mutual NDA with a prepared review and native Word redline in Document Studio right away.
                  </p>
                </div>
                <Button
                  variant="secondary"
                  disabled={creatingMatter}
                  onClick={() => void handleStartSampleNda()}
                >
                  {creatingMatter ? 'Preparing Sample…' : 'Open Sample Mutual NDA'}
                  <ArrowRight size={15} />
                </Button>
              </Card>
            </div>

            {step3Error && (
              <div className="onboard-error" role="alert">
                {step3Error}
              </div>
            )}

            <div className="onboard-footer">
              <Button variant="ghost" onClick={() => setStep(2)}>
                <ArrowLeft size={14} /> Back
              </Button>
              <Button variant="ghost" onClick={onSkip}>
                Go straight to empty workspace
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
