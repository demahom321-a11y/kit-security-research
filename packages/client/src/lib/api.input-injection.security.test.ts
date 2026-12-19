import { describe, expect, it } from 'vitest';

import {
  TEST_SOURCE_TRANSACTION_HASH,
  ensoTransferStatusFixture,
} from './_testing.js';
import {
  ConfigurationError,
  OseroApiClient,
  oseroApiAmount,
  type OseroApiSwapQuoteRequest,
  type OseroApiTransferStatusRequest,
} from './api.js';

const API_KEY = 'osero_test-key';
const BOUNTY_HEADER = 'sherlock-mohamedouaroudf107b5';
const WALLET = '0x1111111111111111111111111111111111111111';

describe('security: request input injection boundaries', () => {
  it('encodes injected bridge values and extension keys as individual query parameters', async () => {
    const bridgePayload = 'across_v4&provider=attacker&sourceChainId=1#fragment';
    const extensionKey = 'x-filter&admin=true';
    const extensionValue = 'x%26role%3Dadmin&token=leak';
    const response = {
      ...ensoTransferStatusFixture('completed'),
      bridge: bridgePayload,
    };
    let requestedUrl = '';

    const fetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      requestedUrl = input.toString();
      const headers = new Headers(init?.headers);
      headers.set('X-Bug-Bounty', BOUNTY_HEADER);
      expect(headers.get('X-Bug-Bounty')).toBe(BOUNTY_HEADER);
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const statusContext = {
      provider: 'enso',
      sourceChainId: 8453,
      destinationChainId: 1,
      bridge: bridgePayload,
      [extensionKey]: extensionValue,
    } as unknown as OseroApiTransferStatusRequest['statusContext'];

    const client = OseroApiClient.create({
      apiKey: API_KEY,
      baseUrl: 'https://api-dev.osero.org/v1/',
      fetch: fetch as typeof globalThis.fetch,
    });
    const result = await client.getSwapStatus({
      sourceTransactionHash: TEST_SOURCE_TRANSACTION_HASH,
      statusContext,
    });

    expect(result.isOk()).toBe(true);
    const parsed = new URL(requestedUrl);
    expect(parsed.searchParams.get('provider')).toBe('enso');
    expect(parsed.searchParams.get('sourceChainId')).toBe('8453');
    expect(parsed.searchParams.get('destinationChainId')).toBe('1');
    expect(parsed.searchParams.get('bridge')).toBe(bridgePayload);
    expect(parsed.searchParams.get(extensionKey)).toBe(extensionValue);
    expect(parsed.searchParams.has('attacker')).toBe(false);
    expect(parsed.searchParams.has('fragment')).toBe(false);
    expect(parsed.searchParams.has('admin')).toBe(false);
    expect(parsed.searchParams.has('token')).toBe(false);
    expect(parsed.hash).toBe('');
  });

  it('serializes quote asset identifiers as JSON string values rather than body fields', async () => {
    const injectedAssetId =
      'custom:asset","admin":true,"referralCode":999,"fromAddress":"0x9999999999999999999999999999999999999999';
    let capturedBody: Record<string, unknown> | undefined;

    const fetch = async (
      _input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      expect(init?.method).toBe('POST');
      expect(init?.headers).toMatchObject({
        'content-type': 'application/json',
        'x-api-key': API_KEY,
      });
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ code: 'TEST_REJECTED' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    };

    const amount = oseroApiAmount(1_000_000n);
    expect(amount.isOk()).toBe(true);
    if (amount.isErr()) return;

    const request: OseroApiSwapQuoteRequest = {
      fromAddress: WALLET,
      fromAssetId: injectedAssetId,
      toAssetId: 'ethereum:susds',
      amount: amount.value,
    };
    const client = OseroApiClient.create({
      apiKey: API_KEY,
      baseUrl: 'https://api-dev.osero.org/v1/',
      fetch: fetch as typeof globalThis.fetch,
    });

    const result = await client.getSwapQuote(request);

    expect(result.isErr()).toBe(true);
    expect(capturedBody?.fromAssetId).toBe(injectedAssetId);
    expect(capturedBody?.toAssetId).toBe('ethereum:susds');
    expect(capturedBody?.amount).toBe('1000000');
    expect(capturedBody?.admin).toBeUndefined();
    expect(capturedBody?.referralCode).toBeUndefined();
    expect(capturedBody?.fromAddress).toBe(WALLET);
    expect(Object.keys(capturedBody ?? {}).sort()).toEqual([
      'amount',
      'fromAddress',
      'fromAssetId',
      'toAssetId',
    ]);
  });

  it('rejects line-break injection in configured API keys before any request', () => {
    expect(() =>
      OseroApiClient.create({
        apiKey: 'valid-key\r\nX-Injected: yes',
      }),
    ).toThrow(ConfigurationError);
  });

  it('rejects line-break injection in per-request API keys before fetch', async () => {
    let calls = 0;
    const fetch = async (): Promise<Response> => {
      calls += 1;
      return new Response(JSON.stringify({ assets: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const client = OseroApiClient.create({
      apiKey: API_KEY,
      baseUrl: 'https://api-dev.osero.org/v1/',
      fetch: fetch as typeof globalThis.fetch,
    });

    const result = await client.getSupportedAssets({
      apiKey: 'valid-key\nX-Injected: yes',
    });

    expect(result.isErr()).toBe(true);
    expect(calls).toBe(0);
  });
});
