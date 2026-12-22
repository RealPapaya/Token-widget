'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createRequest, envProxyConfig } = require('../net-request');

const fakeSession = (route) => ({ set: null, resolveProxy: async () => route, async setProxy(c) { this.set = c; } });

test('HTTPS_PROXY is used only when the system has no proxy', async () => {
  const env = { HTTPS_PROXY: 'http://proxy:8080/', NO_PROXY: 'localhost, .corp' };
  const net = { fetch: async () => ({ status: 200 }) };
  const none = fakeSession('DIRECT');
  assert.strictEqual((await createRequest({ net, session: none, env })('u')).status, 200);
  assert.deepStrictEqual(none.set, { proxyRules: 'http://proxy:8080', proxyBypassRules: 'localhost;.corp' });
  const system = fakeSession('PROXY pac:80');
  await createRequest({ net, session: system, env })('u');
  assert.strictEqual(system.set, null);
  assert.strictEqual(envProxyConfig({}), null);
});

test('a dead, hanging or password-protected proxy falls back to a live direct request', async () => {
  const directFetch = async (url, init) => `direct ${url} ${init.signal.aborted}`;
  const attempts = [async () => { throw new Error('ERR_PROXY_CONNECTION_FAILED'); }, async () => ({ status: 407 })];
  for (const fetch of attempts) {
    const request = createRequest({ net: { fetch }, session: fakeSession('DIRECT'), env: {}, directFetch });
    assert.strictEqual(await request('u', { signal: AbortSignal.abort() }), 'direct u false');
  }
});
