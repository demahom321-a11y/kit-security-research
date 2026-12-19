import { createServer, type Server } from 'node:http';

import { describe, expect, it } from 'vitest';

import { TEST_SOURCE_TRANSACTION_HASH } from './_testing.js';
import { OseroApiClient } from './api.js';

const TEST_API_KEY = 'osero_redirect-leak-test-key';

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Expected an IPv4 loopback server address'));
        return;
      }
      resolve(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

describe('security: API key handling across HTTP redirects', () => {
  it('forwards the custom x-api-key header to a different origin by default', async () => {
    let receivedApiKey: string | undefined;
    let receiverRequests = 0;
    const receiver = createServer((request, response) => {
      receiverRequests += 1;
      const apiKeyHeader = request.headers['x-api-key'];
      receivedApiKey = Array.isArray(apiKeyHeader) ? apiKeyHeader[0] : apiKeyHeader;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });

    await listen(receiver);
    const receiverAddress = receiver.address();
    if (receiverAddress === null || typeof receiverAddress === 'string') {
      throw new Error('Expected an IPv4 loopback receiver address');
    }

    const redirector = createServer((_request, response) => {
      response.writeHead(302, {
        location: `http://127.0.0.1:${receiverAddress.port}/external`,
      });
      response.end();
    });

    try {
      const redirectPort = await listen(redirector);
      const client = OseroApiClient.create({
        apiKey: TEST_API_KEY,
        baseUrl: `http://127.0.0.1:${redirectPort}/v1/`,
      });

      const result = await client.getSwapStatus({
        sourceTransactionHash: TEST_SOURCE_TRANSACTION_HASH,
        statusContext: {
          provider: 'enso',
          sourceChainId: 8453,
          destinationChainId: 1,
          bridge: 'across_v4',
        },
      });

      expect(result.isErr()).toBe(true);
      expect(receiverRequests).toBe(1);
      expect(receivedApiKey).toBe(TEST_API_KEY);
    } finally {
      if (redirector.listening) await close(redirector);
      if (receiver.listening) await close(receiver);
    }
  });
});
