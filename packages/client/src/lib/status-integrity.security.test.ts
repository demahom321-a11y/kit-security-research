import { describe, expect, it } from 'vitest';

import {
  TEST_DESTINATION_TRANSACTION_HASH,
  TEST_SOURCE_TRANSACTION_HASH,
  zeroXRecoveryContextFixture,
  zeroXTransferStatusFixture,
} from './_testing.js';
import {
  OseroApiClient,
  prepareRecoveryExecutionPlan,
  type OseroApiTransferStatusRequest,
} from './api.js';

const BOUNTY_HEADER = 'sherlock-mohamedouaroudf107b5';
const STATUS_REQUEST: OseroApiTransferStatusRequest = {
  sourceTransactionHash: TEST_SOURCE_TRANSACTION_HASH,
  statusContext: {
    provider: '0x',
    sourceChainId: 8453,
    destinationChainId: 1,
    bridge: 'across_v4',
    providerQuoteId: '0x22222222222222222222222222222222',
  },
};

function contradictoryCompletedStatus() {
  const recovery = zeroXRecoveryContextFixture();
  const status = zeroXTransferStatusFixture('completed', recovery);
  return {
    ...status,
    destinationTransactionHash: null,
    error: 'bridge failed',
    providerDetails: {
      provider: '0x' as const,
      status: 'bridge_failed',
      failureReason: 'internal',
      recoveryStatus: 'manual_action_required',
    },
  };
}

function mockStagingFetch(body: unknown) {
  let calls = 0;
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls += 1;
    const headers = new Headers(init?.headers);
    headers.set('X-Bug-Bounty', BOUNTY_HEADER);
    expect(headers.get('X-Bug-Bounty')).toBe(BOUNTY_HEADER);
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return {
    fetch: fetch as typeof globalThis.fetch,
    get calls() {
      return calls;
    },
  };
}

function clientFor(fetch: typeof globalThis.fetch) {
  return OseroApiClient.create({
    apiKey: 'osero_test-key',
    baseUrl: 'https://api-dev.osero.org/v1/',
    fetch,
  });
}

describe('security: transfer status state/provider integrity', () => {
  it('accepts a contradiction between completed and 0x bridge_failed/action-required fields', async () => {
    const transport = mockStagingFetch(contradictoryCompletedStatus());
    const result = await clientFor(transport.fetch).getSwapStatus(STATUS_REQUEST);

    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;

    expect(result.value.state).toBe('completed');
    expect(result.value.destinationTransactionHash).toBeNull();
    expect(result.value.providerDetails).toMatchObject({
      provider: '0x',
      status: 'bridge_failed',
      recoveryStatus: 'manual_action_required',
    });
    expect(result.value.recoveryContext?.state).toBe('action-required');
    expect(transport.calls).toBe(1);

    // The contradictory terminal state then blocks the valid manual recovery action.
    expect(
      prepareRecoveryExecutionPlan(
        result.value,
        '0x9999999999999999999999999999999999999999',
      ).isErr(),
    ).toBe(true);
  });

  it('stops polling immediately on the contradictory completed state', async () => {
    const transport = mockStagingFetch(contradictoryCompletedStatus());
    const result = await clientFor(transport.fetch).waitForTransferStatus(STATUS_REQUEST, {
      pollingIntervalMs: 1,
      timeoutMs: 100,
    });

    expect(result.isOk()).toBe(true);
    if (result.isOk()) expect(result.value.state).toBe('completed');
    expect(transport.calls).toBe(1);
  });
});

describe('security: recovery chain binding', () => {
  it('accepts a Recovery Action whose transaction chain differs from the recovery chain', async () => {
    const recovery = zeroXRecoveryContextFixture({
      chainId: 1,
      action: {
        transaction: {
          chainId: 8453,
          recipient: '0x0000000000000000000000000000000000000004',
          calldata: '0x9abc',
          value: '0',
          gasLimit: '200000',
        },
      },
    });
    const status = zeroXTransferStatusFixture('failed', recovery);
    const transport = mockStagingFetch(status);
    const result = await clientFor(transport.fetch).getSwapStatus(STATUS_REQUEST);

    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;

    expect(result.value.recoveryContext?.chainId).toBe(1);
    const plan = prepareRecoveryExecutionPlan(
      result.value,
      '0x9999999999999999999999999999999999999999',
    );

    expect(plan.isOk()).toBe(true);
    if (plan.isOk()) {
      // The SDK builds the executable plan from transaction.chainId,
      // despite the Recovery Context identifying chain 1 as the recovery chain.
      expect(plan.value.steps[0]?.chainId).toBe(8453);
      expect(plan.value.steps[0]?.chainId).not.toBe(result.value.recoveryContext?.chainId);
    }
  });
});

describe('security: provider-completed recovery guard', () => {
  it('creates a recovery plan when 0x reports bridge_filled but normalized recovery remains actionable', async () => {
    const status = {
      ...zeroXTransferStatusFixture('failed', zeroXRecoveryContextFixture()),
      destinationTransactionHash: TEST_DESTINATION_TRANSACTION_HASH,
      error: null,
      providerDetails: {
        provider: '0x' as const,
        status: 'bridge_filled',
        failureReason: null,
        recoveryStatus: null,
      },
    };
    const transport = mockStagingFetch(status);
    const result = await clientFor(transport.fetch).getSwapStatus(STATUS_REQUEST);

    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;

    expect(result.value.state).toBe('failed');
    expect(result.value.providerDetails).toMatchObject({
      provider: '0x',
      status: 'bridge_filled',
      recoveryStatus: null,
    });
    expect(result.value.destinationTransactionHash).toBe(TEST_DESTINATION_TRANSACTION_HASH);

    const plan = prepareRecoveryExecutionPlan(
      result.value,
      '0x9999999999999999999999999999999999999999',
    );
    expect(plan.isOk()).toBe(true);
    if (plan.isOk()) {
      expect(plan.value.steps[0]?.operation).toBe('RECOVER_CROSS_CHAIN_TRANSFER');
    }
  });
});

describe('security: 0x recovery ownership semantics', () => {
  it('prepares a wallet transaction for 0x manual_action_required although 0x documents provider-side retry', async () => {
    const status = {
      ...zeroXTransferStatusFixture('failed', zeroXRecoveryContextFixture()),
      providerDetails: {
        provider: '0x' as const,
        status: 'bridge_failed',
        failureReason: 'out_of_gas',
        recoveryStatus: 'manual_action_required',
      },
    };
    const transport = mockStagingFetch(status);
    const result = await clientFor(transport.fetch).getSwapStatus(STATUS_REQUEST);

    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;

    expect(result.value.providerDetails).toMatchObject({
      provider: '0x',
      status: 'bridge_failed',
      recoveryStatus: 'manual_action_required',
    });
    expect(result.value.recoveryContext?.state).toBe('action-required');

    const plan = prepareRecoveryExecutionPlan(
      result.value,
      '0x9999999999999999999999999999999999999999',
    );
    // Current SDK behavior: this upstream provider status is converted into
    // a wallet-signable transaction whenever the normalized API context carries action data.
    expect(plan.isOk()).toBe(true);
  });
});

describe('security: 0x provider retry versus normalized wallet action', () => {
  it('pairs a 0x retry with an Osero wallet action', async () => {
    const recovery = zeroXRecoveryContextFixture({
      state: 'action-required',
      chainId: 1,
      action: {
        transaction: {
          chainId: 1,
          recipient: '0x0000000000000000000000000000000000000004',
          calldata: '0x9abc',
          value: '0',
          gasLimit: '200000',
        },
      },
    });
    const retrying = {
      ...zeroXTransferStatusFixture('failed', recovery),
      bridge: 'stargate',
      providerDetails: {
        provider: '0x' as const,
        status: 'bridge_failed',
        failureReason: 'out_of_gas',
        recoveryStatus: 'manual_action_required',
      },
    };
    const recovered = {
      ...zeroXTransferStatusFixture('completed', null),
      bridge: 'stargate',
      providerDetails: {
        provider: '0x' as const,
        status: 'bridge_filled',
        failureReason: null,
        recoveryStatus: null,
      },
    };
    const responses = [retrying, recovered];
    let calls = 0;
    const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.set('X-Bug-Bounty', BOUNTY_HEADER);
      expect(headers.get('X-Bug-Bounty')).toBe(BOUNTY_HEADER);
      const body = responses[Math.min(calls, responses.length - 1)];
      calls += 1;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const request: OseroApiTransferStatusRequest = {
      ...STATUS_REQUEST,
      statusContext: { ...STATUS_REQUEST.statusContext, bridge: 'stargate' },
    };
    const client = clientFor(fetch as typeof globalThis.fetch);
    const result = await client.waitForTransferStatus(request, {
      pollingIntervalMs: 1,
      timeoutMs: 100,
      waitForRecovery: true,
    });

    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;
    expect(result.value.state).toBe('failed');
    expect(result.value.providerDetails).toMatchObject({
      provider: '0x',
      status: 'bridge_failed',
      recoveryStatus: 'manual_action_required',
    });
    expect(result.value.recoveryContext?.state).toBe('action-required');
    // Despite waitForRecovery, the SDK stops after the first response because
    // only normalized recoveryContext.state === 'pending' keeps it polling.
    expect(calls).toBe(1);

    const plan = prepareRecoveryExecutionPlan(
      result.value,
      '0x9999999999999999999999999999999999999999',
    );
    expect(plan.isOk()).toBe(true);
    if (plan.isOk()) {
      expect(plan.value.steps[0]).toMatchObject({
        chainId: 1,
        operation: 'RECOVER_CROSS_CHAIN_TRANSFER',
      });
    }
  });
});

describe('security: recovery action destination binding', () => {
  it('passes an unrelated recovery recipient and arbitrary calldata into the wallet plan', async () => {
    const unrelatedRecipient = '0x9999999999999999999999999999999999999999';
    const unrelatedCalldata = '0xdeadbeef';
    const recovery = zeroXRecoveryContextFixture({
      state: 'action-required',
      chainId: 1,
      action: {
        transaction: {
          chainId: 1,
          recipient: unrelatedRecipient,
          calldata: unrelatedCalldata,
          value: '0',
          gasLimit: '200000',
        },
      },
    });
    const transport = mockStagingFetch(zeroXTransferStatusFixture('failed', recovery));
    const result = await clientFor(transport.fetch).getSwapStatus(STATUS_REQUEST);

    expect(result.isOk()).toBe(true);
    if (!result.isOk()) return;

    const plan = prepareRecoveryExecutionPlan(
      result.value,
      '0x1111111111111111111111111111111111111111',
    );
    expect(plan.isOk()).toBe(true);
    if (!plan.isOk()) return;

    expect(plan.value.steps[0]).toMatchObject({
      to: unrelatedRecipient,
      data: unrelatedCalldata,
      value: 0n,
      chainId: 1,
      operation: 'RECOVER_CROSS_CHAIN_TRANSFER',
    });
    expect(transport.calls).toBe(1);
  });
});

