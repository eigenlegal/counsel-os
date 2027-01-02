import { describe, expect, test } from 'bun:test';
import {
  canonicalLoopbackAttestationUrl,
  isCustomLoopbackEndpoint,
  isLoopbackEndpointAttested,
  isLoopbackUrl,
} from './loopback';

describe('loopback helpers (M2)', () => {
  test('detects loopback URLs and custom loopback endpoints', () => {
    expect(isLoopbackUrl('http://127.0.0.1:4000/v1')).toBe(true);
    expect(isLoopbackUrl('http://localhost:11435')).toBe(true);
    expect(isLoopbackUrl('https://api.openai.com/v1')).toBe(false);

    expect(isCustomLoopbackEndpoint('openai-compatible', 'http://127.0.0.1:4000/v1')).toBe(true);
    expect(isCustomLoopbackEndpoint('ollama', 'http://127.0.0.1:11434')).toBe(false);
    expect(isCustomLoopbackEndpoint('ollama', 'http://127.0.0.1:11435')).toBe(true);
    expect(isCustomLoopbackEndpoint('lmstudio', 'http://127.0.0.1:1234/v1')).toBe(false);
    expect(isCustomLoopbackEndpoint('lmstudio', 'http://127.0.0.1:1235/v1')).toBe(true);
  });

  test('canonicalizes and matches stored per-machine loopback attestations', () => {
    const attested = ['http://127.0.0.1:4000/v1', 'http://127.0.0.1:11435'];

    expect(canonicalLoopbackAttestationUrl('openai-compatible', 'http://127.0.0.1:4000/v1/')).toBe(
      'http://127.0.0.1:4000/v1',
    );
    expect(canonicalLoopbackAttestationUrl('ollama', 'http://127.0.0.1:11435/api/')).toBe(
      'http://127.0.0.1:11435',
    );
    expect(canonicalLoopbackAttestationUrl('openai-compatible', 'https://example.com/v1')).toBeNull();

    expect(isLoopbackEndpointAttested('openai-compatible', 'http://127.0.0.1:4000/v1/', attested)).toBe(true);
    expect(isLoopbackEndpointAttested('ollama', 'http://127.0.0.1:11435/api', attested)).toBe(true);
    expect(isLoopbackEndpointAttested('openai-compatible', 'http://127.0.0.1:4001/v1', attested)).toBe(false);
  });
});
