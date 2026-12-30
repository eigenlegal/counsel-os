import { describe, expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LiveModelsResult, ProviderCapabilityReport } from '@counsel-os/contracts';
import type { CounselClient } from '../client';
import {
  buildHeaderConfigureParams,
  buildHeaderListModelsParams,
  buildHeaderReasoningParams,
  HeaderModelPicker,
  resolveSourceProviderId,
} from './HeaderModelPicker';
import {
  CUSTOM_MODEL_SENTINEL,
  OnboardingWizard,
  resolveOnboardingCloudModel,
  resolveOnboardingModelOptions,
  SIMPLE_CLOUD_PROVIDERS,
} from './OnboardingWizard';

const mockClient = {
  call: async () => {
    throw new Error('not expected during static render');
  },
} as unknown as CounselClient;

describe('OnboardingWizard behavioral tests', () => {
  test('renders neutral cloud provider cards without Recommended bias or hardcoded stale model badges', () => {
    const probeReports: ProviderCapabilityReport[] = [
      {
        vendor: 'openai',
        name: 'OpenAI',
        group: 'hosted',
        available: true,
        locality: 'cloud',
        configured: false,
        statusMessage: 'Not configured',
        models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' }],
      },
      {
        vendor: 'anthropic',
        name: 'Anthropic',
        group: 'hosted',
        available: true,
        locality: 'cloud',
        configured: false,
        statusMessage: 'Not configured',
        models: [{ id: 'claude-fable-5-2', label: 'Claude Fable 5.2' }],
      },
      {
        vendor: 'google',
        name: 'Google Gemini',
        group: 'hosted',
        available: true,
        locality: 'cloud',
        configured: false,
        statusMessage: 'Not configured',
        models: [{ id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro' }],
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(OnboardingWizard, {
        client: mockClient,
        probeReports,
        secretStorage: 'keychain',
        hasLocalModel: false,
        existingPracticeText: '',
        existingPracticeVersion: null,
        onProviderConnected: async () => {},
        onPracticeSaved: () => {},
        onMatterReady: async () => {},
        onSkip: () => {},
      }),
    );

    expect(SIMPLE_CLOUD_PROVIDERS.map(p => p.name)).toEqual(['OpenAI', 'Anthropic', 'Google Gemini']);
    expect(html).toContain('OpenAI');
    expect(html).toContain('Anthropic');
    expect(html).toContain('Google Gemini');
    expect(html).toContain('Load Models');
    expect(html).not.toContain('Recommended');
    expect(html).not.toContain('Claude Sonnet 4.5');
    expect(html).not.toContain('Gemini 2.5 Pro');
  });

  test('renders local-first hero and tucks cloud options into disclosure when a local model is detected', () => {
    const probeReports: ProviderCapabilityReport[] = [
      {
        vendor: 'ollama',
        name: 'Ollama (Local)',
        group: 'local',
        available: true,
        locality: 'local',
        configured: true,
        statusMessage: 'Running locally',
        baseURL: 'http://127.0.0.1:11434',
        models: [{ id: 'qwen3:14b', label: 'Qwen 3 14B' }],
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(OnboardingWizard, {
        client: mockClient,
        probeReports,
        secretStorage: 'keychain',
        hasLocalModel: true,
        existingPracticeText: '',
        existingPracticeVersion: null,
        onProviderConnected: async () => {},
        onPracticeSaved: () => {},
        onMatterReady: async () => {},
        onSkip: () => {},
      }),
    );

    expect(html).toContain('Private AI ready on this computer');
    expect(html).toContain('Use Local AI');
    expect(html).toContain('Or connect a cloud model');
  });

  test('prefers live models over probe fallback and resolves custom model IDs cleanly', () => {
    const report: ProviderCapabilityReport = {
      vendor: 'openai',
      name: 'OpenAI',
      group: 'hosted',
      available: true,
      locality: 'cloud',
      configured: true,
      statusMessage: 'Configured',
      models: [{ id: 'fallback-model', label: 'Fallback' }],
    };
    const live: LiveModelsResult = {
      vendor: 'openai',
      source: 'live',
      models: [{ id: 'gpt-6.3-astra', label: 'gpt-6.3-astra' }],
    };

    expect(resolveOnboardingModelOptions(live, report).map(m => m.id)).toEqual(['gpt-6.3-astra']);
    expect(resolveOnboardingModelOptions(null, report).map(m => m.id)).toEqual(['fallback-model']);
    expect(resolveOnboardingModelOptions({ vendor: 'openai', source: 'live', models: [] }, report).map(m => m.id)).toEqual([
      'fallback-model',
    ]);

    expect(resolveOnboardingCloudModel('gpt-6.3-astra', 'ignored')).toBe('gpt-6.3-astra');
    expect(resolveOnboardingCloudModel(CUSTOM_MODEL_SENTINEL, '  my-custom-snapshot-v2  ')).toBe('my-custom-snapshot-v2');
  });
});

describe('HeaderModelPicker & header reasoning scoping', () => {
  test('derives fromProviderId from the active or matching configured row and omits renderer baseURL overrides', () => {
    const allowed = [
      { id: 'openai/gw-model-1', vendor: 'openai', locality: 'cloud' },
      { id: 'azure/dep-a', vendor: 'azure', locality: 'cloud' },
      { id: 'openai-compatible/m1', vendor: 'openai-compatible', locality: 'local' },
    ];

    const activeGw = allowed[0]!;
    expect(resolveSourceProviderId('openai', activeGw, allowed)).toBe('openai/gw-model-1');
    expect(resolveSourceProviderId('azure', activeGw, allowed)).toBe('azure/dep-a');
    expect(resolveSourceProviderId('openai-compatible', activeGw, allowed)).toBe('openai-compatible/m1');
    expect(resolveSourceProviderId('ollama', activeGw, allowed)).toBeUndefined();

    expect(buildHeaderListModelsParams('openai', 'openai/gw-model-1', 'https://api.openai.com/v1')).toEqual({
      vendor: 'openai',
      fromProviderId: 'openai/gw-model-1',
    });
    expect(buildHeaderConfigureParams('azure', 'dep-b', 'azure/dep-a', undefined)).toEqual({
      id: 'azure/dep-b',
      fromProviderId: 'azure/dep-a',
      makeDefault: true,
    });
    expect(buildHeaderConfigureParams('ollama', 'qwen3:14b', undefined, 'http://127.0.0.1:11434')).toEqual({
      id: 'ollama/qwen3:14b',
      baseURL: 'http://127.0.0.1:11434',
      makeDefault: true,
    });
  });

  test('scopes header reasoning changes to the active thread without mutating the vault default', () => {
    expect(buildHeaderReasoningParams('high', 'thread-123')).toEqual({
      reasoningEffort: 'high',
      threadId: 'thread-123',
      persistVaultDefault: false,
    });
    expect(buildHeaderReasoningParams('low', null)).toEqual({
      reasoningEffort: 'low',
      persistVaultDefault: true,
    });
  });

  test('renders HeaderModelPicker trigger with active provider label', () => {
    const html = renderToStaticMarkup(
      React.createElement(HeaderModelPicker, {
        client: mockClient,
        selectedProvider: 'azure/dep-a',
        allowedProviders: [{ id: 'azure/dep-a', vendor: 'azure', locality: 'cloud' }],
        probeReports: [],
        effectiveLocality: 'enterprise_only',
        friendlyLabel: p => `Azure · ${p.id.split('/')[1]}`,
        onSelectProvider: () => {},
        onProviderConfigured: async () => {},
      }),
    );
    expect(html).toContain('Azure · dep-a');
    expect(html).toContain('aria-label="Active AI model"');
  });
});
