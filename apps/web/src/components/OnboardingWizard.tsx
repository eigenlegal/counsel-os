import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  ExternalLink,
  FileText,
  Laptop,
  Lock,
  Scale,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import type { MatterLocality, ProviderCapabilityReport } from '@counsel-os/contracts';
import type { CounselClient } from '../client';
import { Badge, Button, Card, Disclosure, Switch } from './ui/primitives';
import { buildPracticeMarkdown, PRACTICE_TEMPLATES } from './practiceTemplates';

interface OnboardingWizardProps {
  client: CounselClient;
  probeReports: ProviderCapabilityReport[];
  existingPracticeText: string;
  existingPracticeVersion: string | null;
  onProviderConnected: (providerId: string) => Promise<void>;
  onPracticeSaved: (content: string, version: string) => void;
  onMatterReady: (matterId: string, opts?: { openDocPath?: string; threadId?: string }) => Promise<void>;
  onSkip: () => void;
}

const SIMPLE_CLOUD_PROVIDERS = [
  {
    prefix: 'openai',
    name: 'OpenAI',
    model: 'gpt-5',
    modelLabel: 'GPT-5',
    tagline: 'Fast, reliable all-around contract review and redlining.',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPlaceholder: 'sk-...',
  },
  {
    prefix: 'anthropic',
    name: 'Anthropic',
    model: 'claude-sonnet-4-5',
    modelLabel: 'Claude Sonnet 4.5',
    tagline: 'Nuanced legal reasoning, prose drafting, and surgical markups.',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyPlaceholder: 'sk-ant-...',
  },
  {
    prefix: 'google',
    name: 'Google Gemini',
    model: 'gemini-2.5-pro',
    modelLabel: 'Gemini 2.5 Pro',
    tagline: '1M-token context window for massive closing sets and data rooms.',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyPlaceholder: 'AIza...',
  },
] as const;

export function OnboardingWizard({
  client,
  probeReports,
  existingPracticeText,
  existingPracticeVersion,
  onProviderConnected,
  onPracticeSaved,
  onMatterReady,
  onSkip,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Step 1: AI Provider
  const [chosenCloud, setChosenCloud] = useState<'openai' | 'anthropic' | 'google'>('openai');
  const [apiKey, setApiKey] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [step1Error, setStep1Error] = useState('');
  const [connectedModelLabel, setConnectedModelLabel] = useState('');

  // Enterprise / Advanced inside Disclosure
  const [entVendor, setEntVendor] = useState<'azure' | 'bedrock' | 'vertex' | 'openai-compatible'>('azure');
  const [entModel, setEntModel] = useState('gpt-5');
  const [entKey, setEntKey] = useState('');
  const [entBaseUrl, setEntBaseUrl] = useState('');
  const [entResource, setEntResource] = useState('');
  const [entRegion, setEntRegion] = useState('us-east-1');
  const [entAccessKey, setEntAccessKey] = useState('');
  const [entSecretKey, setEntSecretKey] = useState('');
  const [entProject, setEntProject] = useState('');

  // Step 2: Practice profile
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('in-house-commercial');
  const [roleText, setRoleText] = useState('');
  const [sideText, setSideText] = useState('');
  const [toneText, setToneText] = useState('');
  const [savingPractice, setSavingPractice] = useState(false);
  const [step2Error, setStep2Error] = useState('');

  // Step 3: First matter
  const [firstMatterLocalOnly, setFirstMatterLocalOnly] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [creatingMatter, setCreatingMatter] = useState(false);
  const [step3Error, setStep3Error] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const detectedLocal = useMemo(
    () => probeReports.find(r => r.locality === 'local' && r.configured && r.models.length > 0) ?? null,
    [probeReports],
  );

  const activeCloud = SIMPLE_CLOUD_PROVIDERS.find(p => p.prefix === chosenCloud)!;
  const activeTemplate = PRACTICE_TEMPLATES.find(t => t.id === selectedTemplateId) ?? PRACTICE_TEMPLATES[0]!;

  async function handleConnectLocalOneClick() {
    if (!detectedLocal) return;
    setConnecting(true);
    setStep1Error('');
    try {
      const modelId = detectedLocal.models[0]!.id;
      const fullId = `${detectedLocal.vendor}/${modelId}`;
      await client.call('providers.test', { id: fullId });
      const res = await client.call<{ id: string }>('providers.configure', { id: fullId, makeDefault: true });
      setConnectedModelLabel(`${detectedLocal.name} (${modelId})`);
      await onProviderConnected(res.id);
      setStep(2);
    } catch (err) {
      setStep1Error(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  }

  async function handleConnectCloud(e: React.FormEvent) {
    e.preventDefault();
    if (!apiKey.trim()) {
      setStep1Error(`Paste your ${activeCloud.name} API key to continue.`);
      return;
    }
    setConnecting(true);
    setStep1Error('');
    const fullId = `${activeCloud.prefix}/${activeCloud.model}`;
    try {
      await client.call('providers.test', { id: fullId, apiKey: apiKey.trim() });
      const res = await client.call<{ id: string }>('providers.configure', {
        id: fullId,
        apiKey: apiKey.trim(),
        makeDefault: true,
      });
      setApiKey('');
      setConnectedModelLabel(`${activeCloud.name} ${activeCloud.modelLabel}`);
      await onProviderConnected(res.id);
      setStep(2);
    } catch (err) {
      setStep1Error(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  }

  async function handleConnectEnterprise(e: React.FormEvent) {
    e.preventDefault();
    setConnecting(true);
    setStep1Error('');
    const fullId = `${entVendor}/${entModel.trim()}`;
    const extra: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    if (entVendor === 'azure') {
      if (entResource.trim()) extra['resourceName'] = entResource.trim();
      if (entKey.trim()) secrets['apiKey'] = entKey.trim();
    } else if (entVendor === 'bedrock') {
      if (entRegion.trim()) extra['region'] = entRegion.trim();
      if (entAccessKey.trim()) secrets['accessKeyId'] = entAccessKey.trim();
      if (entSecretKey.trim()) secrets['secretAccessKey'] = entSecretKey.trim();
    } else if (entVendor === 'vertex') {
      if (entProject.trim()) extra['project'] = entProject.trim();
    }
    try {
      const res = await client.call<{ id: string }>('providers.configure', {
        id: fullId,
        ...(entKey.trim() ? { apiKey: entKey.trim() } : {}),
        ...(entBaseUrl.trim() ? { baseURL: entBaseUrl.trim() } : {}),
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
        makeDefault: true,
      });
      setConnectedModelLabel(res.id);
      await onProviderConnected(res.id);
      setStep(2);
    } catch (err) {
      setStep1Error(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  }

  async function handleSavePracticeStep() {
    setSavingPractice(true);
    setStep2Error('');
    try {
      const content = buildPracticeMarkdown({
        template: activeTemplate,
        role: roleText,
        side: sideText,
        tone: toneText,
      });
      const saved = await client.savePractice(content, existingPracticeVersion);
      onPracticeSaved(content, saved.version);
      setStep(3);
    } catch (err) {
      // If disk version changed, fetch latest version once and save cleanly.
      try {
        const latest = await client.getPractice();
        const content = buildPracticeMarkdown({
          template: activeTemplate,
          role: roleText,
          side: sideText,
          tone: toneText,
        });
        const saved = await client.savePractice(content, latest.version);
        onPracticeSaved(content, saved.version);
        setStep(3);
      } catch (err2) {
        setStep2Error(err2 instanceof Error ? err2.message : err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSavingPractice(false);
    }
  }

  async function handleFirstUpload(files: FileList | null) {
    if (!files || files.length === 0) return;
    setCreatingMatter(true);
    setStep3Error('');
    try {
      const first = files[0]!;
      const title = first.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'New Matter';
      const locality: MatterLocality = firstMatterLocalOnly ? 'local_only' : 'standard';
      const created = await client.call<{ id: string }>('matters.create', { title, locality });
      let lastPath: string | undefined;
      for (const f of Array.from(files)) {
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
    setCreatingMatter(true);
    setStep3Error('');
    try {
      const res = await client.call<{
        matter: { id: string };
        thread: { id: string };
        samplePath: string;
      }>('matters.createSample', {
        locality: firstMatterLocalOnly ? 'local_only' : 'standard',
      });
      await onMatterReady(res.matter.id, { openDocPath: res.samplePath, threadId: res.thread.id });
    } catch (err) {
      setStep3Error(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingMatter(false);
    }
  }

  const practiceAlreadyCustomized =
    existingPracticeText.trim().length > 160 && !existingPracticeText.includes('Describe your role, organization');

  return (
    <div className="onboard-backdrop">
      <div className="onboard-shell">
        <div className="onboard-header">
          <div className="onboard-brand-row">
            <div className="onboard-mark" aria-hidden="true">
              <Scale size={18} strokeWidth={1.75} />
            </div>
            <div>
              <div className="onboard-eyebrow">Counsel OS</div>
              <h1 className="onboard-title">
                {step === 1 && 'Connect your AI assistant'}
                {step === 2 && 'Tailor to your practice'}
                {step === 3 && 'Open your first matter'}
              </h1>
            </div>
          </div>

          <div className="onboard-steps" aria-label="Setup progress">
            {[
              { n: 1, label: 'AI Model' },
              { n: 2, label: 'Your Practice' },
              { n: 3, label: 'First Matter' },
            ].map(item => (
              <div
                key={item.n}
                className={`onboard-step ${step === item.n ? 'is-current' : step > item.n ? 'is-done' : ''}`}
              >
                <span className="onboard-step-num">
                  {step > item.n ? <CheckCircle2 size={14} /> : item.n}
                </span>
                <span>{item.label}</span>
              </div>
            ))}
          </div>
        </div>

        {step === 1 && (
          <div className="onboard-body">
            <p className="onboard-lead">
              Your documents stay as ordinary Word and Markdown files on your computer. Choose which AI model should help review, draft, and redline.
            </p>

            {detectedLocal && (
              <Card tone="forest" className="onboard-local-hero">
                <div className="onboard-local-meta">
                  <div className="onboard-local-icon">
                    <Laptop size={18} strokeWidth={1.75} />
                  </div>
                  <div>
                    <div className="onboard-card-title-row">
                      <strong>Private AI detected on this computer</strong>
                      <Badge tone="local" dot>100% Offline · Free</Badge>
                    </div>
                    <p className="muted" style={{ margin: '4px 0 0' }}>
                      {detectedLocal.name} is running with {detectedLocal.models.length}{' '}
                      {detectedLocal.models.length === 1 ? 'model' : 'models'} ready ({detectedLocal.models[0]!.label}). No data ever leaves your computer.
                    </p>
                  </div>
                </div>
                <Button
                  variant="forest"
                  size="lg"
                  disabled={connecting}
                  onClick={() => void handleConnectLocalOneClick()}
                >
                  {connecting ? 'Connecting…' : 'Use Local AI'}
                  <ArrowRight size={15} />
                </Button>
              </Card>
            )}

            <div className="onboard-grid-3">
              {SIMPLE_CLOUD_PROVIDERS.map(p => (
                <Card
                  key={p.prefix}
                  interactive
                  selected={chosenCloud === p.prefix}
                  onClick={() => {
                    setChosenCloud(p.prefix);
                    setStep1Error('');
                  }}
                  className="onboard-provider-card"
                >
                  <div className="onboard-card-title-row">
                    <strong>{p.name}</strong>
                    <Badge tone="neutral">{p.modelLabel}</Badge>
                  </div>
                  <p className="muted" style={{ margin: '6px 0 0', lineHeight: 1.45 }}>
                    {p.tagline}
                  </p>
                </Card>
              ))}
            </div>

            <Card className="onboard-key-panel">
              <form onSubmit={handleConnectCloud} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="onboard-key-header">
                  <div>
                    <strong>Connect {activeCloud.name} ({activeCloud.modelLabel})</strong>
                    <div className="muted" style={{ marginTop: 3 }}>
                      API keys are separate from a ChatGPT Plus or Claude Pro login and bill only pennies per contract. Stored encrypted in your OS Keychain.
                    </div>
                  </div>
                  <a
                    className="ui-ext-link"
                    href={activeCloud.keyUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Get API Key <ExternalLink size={13} />
                  </a>
                </div>

                <div style={{ display: 'flex', gap: 10 }}>
                  <input
                    className="ui-input"
                    style={{ flex: 1 }}
                    type="password"
                    autoFocus
                    placeholder={`Paste your ${activeCloud.name} API key (${activeCloud.keyPlaceholder})`}
                    value={apiKey}
                    onChange={e => setApiKey(e.target.value)}
                  />
                  <Button variant="primary" size="lg" type="submit" disabled={connecting || !apiKey.trim()}>
                    {connecting ? 'Verifying…' : 'Verify & Connect'}
                    <ArrowRight size={15} />
                  </Button>
                </div>

                {step1Error && (
                  <div className="onboard-error" role="alert">
                    {step1Error}
                  </div>
                )}
              </form>
            </Card>

            <Disclosure
              title="Firm IT & Enterprise Cloud Accounts"
              subtitle="Azure OpenAI, Amazon Bedrock, Google Vertex AI, or a firm-hosted gateway"
            >
              <form onSubmit={handleConnectEnterprise} className="onboard-ent-form">
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <select
                    className="ui-select"
                    value={entVendor}
                    onChange={e => {
                      const v = e.target.value as typeof entVendor;
                      setEntVendor(v);
                      setEntModel(
                        v === 'bedrock'
                          ? 'us.anthropic.claude-sonnet-4-5-v1:0'
                          : v === 'vertex'
                            ? 'gemini-2.5-pro'
                            : 'gpt-5',
                      );
                    }}
                  >
                    <option value="azure">Azure OpenAI</option>
                    <option value="bedrock">Amazon Bedrock</option>
                    <option value="vertex">Google Vertex AI</option>
                    <option value="openai-compatible">Private OpenAI-Compatible Gateway</option>
                  </select>
                  <input
                    className="ui-input"
                    style={{ flex: 1 }}
                    placeholder="Deployment / model ID"
                    value={entModel}
                    onChange={e => setEntModel(e.target.value)}
                  />
                </div>

                {entVendor === 'azure' && (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      className="ui-input"
                      style={{ flex: 1 }}
                      placeholder="Azure Resource Name"
                      value={entResource}
                      onChange={e => setEntResource(e.target.value)}
                    />
                    <input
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
                      className="ui-input"
                      placeholder="AWS Region (e.g. us-east-1)"
                      value={entRegion}
                      onChange={e => setEntRegion(e.target.value)}
                    />
                    <input
                      className="ui-input"
                      style={{ flex: 1 }}
                      placeholder="AWS Access Key ID"
                      value={entAccessKey}
                      onChange={e => setEntAccessKey(e.target.value)}
                    />
                    <input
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
                    className="ui-input"
                    placeholder="Google Cloud Project ID"
                    value={entProject}
                    onChange={e => setEntProject(e.target.value)}
                  />
                )}

                {entVendor === 'openai-compatible' && (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      className="ui-input"
                      style={{ flex: 1 }}
                      placeholder="Gateway Base URL (https://... or http://127.0.0.1:...)"
                      value={entBaseUrl}
                      onChange={e => setEntBaseUrl(e.target.value)}
                    />
                    <input
                      className="ui-input"
                      style={{ flex: 1 }}
                      type="password"
                      placeholder="API Key (optional for local)"
                      value={entKey}
                      onChange={e => setEntKey(e.target.value)}
                    />
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <Button variant="primary" type="submit" disabled={connecting || !entModel.trim()}>
                    <Building2 size={14} />
                    Connect Enterprise Account
                  </Button>
                </div>
              </form>
            </Disclosure>

            <div className="onboard-footer">
              <div className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <ShieldCheck size={14} />
                Sensitive matters can be locked to this computer at any time.
              </div>
              <Button variant="ghost" size="sm" onClick={onSkip}>
                Skip setup for now
              </Button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="onboard-body">
            <div className="onboard-connected-pill">
              <CheckCircle2 size={15} />
              Connected to <strong>{connectedModelLabel || 'your AI model'}</strong>
            </div>

            <p className="onboard-lead">
              Choose a starting profile so Counsel OS reviews contracts using your risk posture and voice. You can edit this plain-language document anytime.
            </p>

            <div className="onboard-grid-2">
              {PRACTICE_TEMPLATES.map(tpl => (
                <Card
                  key={tpl.id}
                  interactive
                  selected={selectedTemplateId === tpl.id}
                  onClick={() => setSelectedTemplateId(tpl.id)}
                  className="onboard-template-card"
                >
                  <strong>{tpl.title}</strong>
                  <div className="muted" style={{ marginTop: 4 }}>{tpl.subtitle}</div>
                </Card>
              ))}
            </div>

            <Card tone="subtle" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Optional quick customization</div>
              <input
                className="ui-input"
                placeholder={`Your role (default: ${activeTemplate.defaultRole})`}
                value={roleText}
                onChange={e => setRoleText(e.target.value)}
              />
              <input
                className="ui-input"
                placeholder={`Typical side (default: ${activeTemplate.defaultSide})`}
                value={sideText}
                onChange={e => setSideText(e.target.value)}
              />
              <input
                className="ui-input"
                placeholder="Drafting tone (optional — e.g. concise, formal, commercial)"
                value={toneText}
                onChange={e => setToneText(e.target.value)}
              />
            </Card>

            {step2Error && (
              <div className="onboard-error" role="alert">
                {step2Error}
              </div>
            )}

            <div className="onboard-footer">
              <Button variant="ghost" onClick={() => setStep(3)}>
                {practiceAlreadyCustomized ? 'Keep existing Your Practice' : 'Skip for now'}
              </Button>
              <Button variant="primary" size="lg" disabled={savingPractice} onClick={() => void handleSavePracticeStep()}>
                {savingPractice ? 'Saving…' : 'Save Practice & Continue'}
                <ArrowRight size={15} />
              </Button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="onboard-body">
            <p className="onboard-lead">
              Start with a real contract from your computer, or test-drive Counsel OS right away with a built-in sample Mutual NDA.
            </p>

            <div className="onboard-grid-2">
              <Card
                className={`onboard-drop-card ${dragOver ? 'is-dragover' : ''}`}
                onDragOver={e => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={e => {
                  e.preventDefault();
                  setDragOver(false);
                  void handleFirstUpload(e.dataTransfer.files);
                }}
              >
                <div className="onboard-drop-icon">
                  <Upload size={22} strokeWidth={1.6} />
                </div>
                <strong>Drop a Word (.docx) or PDF contract</strong>
                <p className="muted" style={{ margin: '4px 0 12px', textAlign: 'center' }}>
                  Counsel OS never overwrites your original file. Redlines are saved as new dated copies.
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".docx,.pdf,.md,.txt"
                  style={{ display: 'none' }}
                  onChange={e => void handleFirstUpload(e.target.files)}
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
                <div className="onboard-drop-icon">
                  <Sparkles size={22} strokeWidth={1.6} />
                </div>
                <strong>Try a Sample Mutual NDA</strong>
                <p className="muted" style={{ margin: '4px 0 14px', textAlign: 'center' }}>
                  Open a ready-to-review Mutual NDA with real trap clauses (residual knowledge, 5-year survival, $5k cap) to see Document Studio and Word redlining in 15 seconds.
                </p>
                <Button
                  variant="forest"
                  disabled={creatingMatter}
                  onClick={() => void handleStartSampleNda()}
                >
                  {creatingMatter ? 'Preparing Sample…' : 'Open Sample Mutual NDA'}
                  <ArrowRight size={15} />
                </Button>
              </Card>
            </div>

            <Card tone="subtle" className="onboard-privacy-row">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <Lock size={16} strokeWidth={1.75} />
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>Keep this matter strictly on my computer</div>
                  <div className="muted">
                    Blocks all cloud AI models and external connectors for this matter (requires a local model like Ollama).
                  </div>
                </div>
              </div>
              <Switch
                checked={firstMatterLocalOnly}
                onCheckedChange={setFirstMatterLocalOnly}
                aria-label="Keep this matter strictly on my computer"
              />
            </Card>

            {step3Error && (
              <div className="onboard-error" role="alert">
                {step3Error}
              </div>
            )}

            <div className="onboard-footer">
              <Button variant="ghost" onClick={() => setStep(2)}>
                Back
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
