import { describe, expect, it, vi } from 'vitest';

import {
  oseroApiAmount,
  OseroApiClient,
  type OseroApiFetch,
  type OseroApiRefreshContext,
  type OseroApiSwapQuoteRequest,
  type OseroApiTransferStatusRequest,
} from './api.js';
import { CancelError, ConfigurationError } from './errors.js';

const WALLET = '0x1111111111111111111111111111111111111111' as const;
const SOURCE_HASH = `0x${'1'.repeat(64)}` as const;

function makeFetchSpy(): { fetch: OseroApiFetch; calls: ReturnType<typeof vi.fn> } {
  const calls = vi.fn();
  const fetch = vi.fn(async (..._args: Parameters<OseroApiFetch>) => {
    calls();
    return new Response(JSON.stringify({ assets: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as OseroApiFetch;
  return { fetch, calls };
}

function validInputs(): {
  quote: OseroApiSwapQuoteRequest;
  refresh: OseroApiRefreshContext;
  status: OseroApiTransferStatusRequest;
} {
  const amount = oseroApiAmount(1_000_000n);
  if (amount.isErr()) throw amount.error;

  return {
    quote: {
      fromAddress: WALLET,
      fromAssetId: 'base:usdc',
      toAssetId: 'ethereum:susds',
      amount: amount.value,
    },
    refresh: {
      provider: 'enso',
      walletAddress: WALLET,
      sourceAssetId: 'base:usdc',
      destinationAssetId: 'ethereum:susds',
      amount: '1000000',
      slippage: { bps: '5', percent: '0.05' },
      referralCode: null,
    },
    status: {
      sourceTransactionHash: SOURCE_HASH,
      statusContext: {
        provider: 'enso',
        sourceChainId: 8453,
        destinationChainId: 1,
        bridge: 'across_v4',
      },
    },
  };
}

describe('API-key preflight security boundary', () => {
  it('does not send any in-scope API request when no API-key source exists', async () => {
    const transport = makeFetchSpy();
    const client = OseroApiClient.create({ fetch: transport.fetch });
    const inputs = validInputs();

    const results = await Promise.all([
      client.getSupportedAssets(),
      client.getSwapQuote(inputs.quote),
      client.refreshSwapQuote(inputs.refresh),
      client.getSwapStatus(inputs.status),
    ]);

    expect(results).toHaveLength(4);
    for (const result of results) {
      expect(result.isErr()).toBe(true);
      if (result.isErr()) expect(result.error.code).toBe('VALIDATION_ERROR');
    }
    expect(transport.fetch).not.toHaveBeenCalled();
    expect(transport.calls).not.toHaveBeenCalled();
  });

  it('rejects an empty key-provider result before invoking fetch', async () => {
    const transport = makeFetchSpy();
    const provider = vi.fn(async () => '');
    const client = OseroApiClient.create({
      apiKeyProvider: provider,
      fetch: transport.fetch,
    });

    const result = await client.getSupportedAssets();

    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.code).toBe('VALIDATION_ERROR');
    expect(provider).toHaveBeenCalledTimes(1);
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it('wraps a rejected key provider and never falls through to an unauthenticated request', async () => {
    const transport = makeFetchSpy();
    const provider = vi.fn(async (): Promise<string> => {
      throw new Error('synthetic provider failure');
    });
    const client = OseroApiClient.create({
      apiKeyProvider: provider,
      fetch: transport.fetch,
    });

    const result = await client.getSupportedAssets();

    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error).toBeInstanceOf(ConfigurationError);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it('fails closed when a per-request empty key overrides a configured static key', async () => {
    const transport = makeFetchSpy();
    const client = OseroApiClient.create({
      apiKey: 'osero_synthetic-static-key',
      fetch: transport.fetch,
    });

    const result = await client.getSupportedAssets({ apiKey: '' });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error.code).toBe('VALIDATION_ERROR');
    expect(transport.fetch).not.toHaveBeenCalled();
  });

  it('does not resolve a key provider or send a request after pre-abort', async () => {
    const transport = makeFetchSpy();
    const provider = vi.fn(async () => 'osero_synthetic-provider-key');
    const client = OseroApiClient.create({
      apiKeyProvider: provider,
      fetch: transport.fetch,
    });
    const controller = new AbortController();
    controller.abort(new Error('synthetic cancellation'));

    const result = await client.getSupportedAssets({ signal: controller.signal });

    expect(result.isErr()).toBe(true);
    if (result.isErr()) expect(result.error).toBeInstanceOf(CancelError);
    expect(provider).not.toHaveBeenCalled();
    expect(transport.fetch).not.toHaveBeenCalled();
  });
});
