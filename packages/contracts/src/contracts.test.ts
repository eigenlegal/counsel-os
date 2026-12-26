import { describe, expect, test } from 'bun:test';
import {
  isAllowedBaseURL,
  isLoopbackURL,
  isTerminalRunEvent,
  MatterPolicy,
  prefixOf,
  RpcRequest,
  vendorSecretShapeFor,
} from './index';

describe('@counsel-os/contracts', () => {
  test('base URL policy allows https and loopback http only', () => {
    expect(isAllowedBaseURL('https://api.openai.com/v1')).toBe(true);
    expect(isAllowedBaseURL('http://127.0.0.1:11434/api')).toBe(true);
    expect(isAllowedBaseURL('http://localhost:1234/v1')).toBe(true);
    expect(isAllowedBaseURL('http://[::1]:8080/v1')).toBe(true);
    expect(isAllowedBaseURL('http://127.0.0.1.attacker.example/v1')).toBe(false);
    expect(isAllowedBaseURL('http://api.openai.com/v1')).toBe(false);
    expect(isAllowedBaseURL('file:///etc/passwd')).toBe(false);
    expect(isLoopbackURL('http://localhost:11434')).toBe(true);
    expect(isLoopbackURL('https://api.anthropic.com')).toBe(false);
  });

  test('vendor prefix and secret-shape lookup cover local, hosted, and enterprise providers', () => {
    expect(prefixOf('openai/gpt-5')).toBe('openai');
    expect(prefixOf('ollama/qwen3:14b')).toBe('ollama');
    expect(vendorSecretShapeFor('ollama')?.locality).toBe('local');
    expect(vendorSecretShapeFor('openai-compatible')?.locality).toBe('by-baseURL');
    expect(vendorSecretShapeFor('bedrock')?.fields?.length).toBeGreaterThan(0);
  });

  test('matter policy defaults to standard locality and working mode', () => {
    const parsed = MatterPolicy.parse({});
    expect(parsed).toEqual({ locality: 'standard', interactionMode: 'working', source: 'default' });
  });

  test('terminal run event classification and RPC schema validation', () => {
    expect(isTerminalRunEvent({ type: 'text', text: 'hi' })).toBe(false);
    expect(isTerminalRunEvent({ type: 'done', output: 'ok', usage: { inputTokens: 1, outputTokens: 2 } })).toBe(true);
    expect(isTerminalRunEvent({ type: 'error', message: 'boom' })).toBe(true);
    expect(RpcRequest.safeParse({ id: '1', method: 'matters.list' }).success).toBe(true);
    expect(RpcRequest.safeParse({ id: '1', method: 'unknown.method' }).success).toBe(false);
  });
});
