'use strict';
// fetch() that works behind company proxies: Chromium's stack follows the
// system proxy / PAC, HTTPS_PROXY fills in when the system has none, and a
// failure there is retried on Node's direct connection.
const DIRECT_TIMEOUT_MS = 20000;
const PROBE_URL = 'https://api.anthropic.com/';

function envProxyConfig(env) {
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy;
  if (!proxy) return null;
  const bypass = env.NO_PROXY || env.no_proxy || '';
  return { proxyRules: proxy.replace(/\/+$/, ''), proxyBypassRules: bypass.split(',').map((s) => s.trim()).filter(Boolean).join(';') };
}

function createRequest({ net, session, env = process.env, directFetch = fetch }) {
  let ready = null;
  async function prepare() {
    const config = envProxyConfig(env);
    if (config && await session.resolveProxy(PROBE_URL) === 'DIRECT') await session.setProxy(config);
  }
  return async function request(url, init) {
    ready = ready || prepare().catch(() => {});
    await ready;
    try {
      const res = await net.fetch(url, { ...init, credentials: 'omit', cache: 'no-store' });
      if (res.status !== 407) return res;
    } catch {}
    // A proxy that hangs has used up the caller's signal, so this gets its own.
    return directFetch(url, { ...init, signal: AbortSignal.timeout(DIRECT_TIMEOUT_MS) });
  };
}

module.exports = { createRequest, envProxyConfig };
