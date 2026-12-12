#!/usr/bin/env node
/**
 * Load test for the gateway. No dependencies (Node 20+ built-in fetch).
 *
 *   node scripts/benchmark.js [--base http://localhost:3000] [--duration 8] [--concurrency 50] [--upstream-delay 25]
 *
 * It starts a mock upstream with a fixed artificial latency, registers a throwaway tenant pointing at
 * it, then measures: (1) cache MISS path, (2) cache HIT path, (3) rate-limit enforcement under a burst.
 */
const http = require('http');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const BASE = arg('base', 'http://localhost:3000');
const DURATION_S = Number(arg('duration', 8));
const CONCURRENCY = Number(arg('concurrency', 50));
const UPSTREAM_DELAY_MS = Number(arg('upstream-delay', 25));
const UPSTREAM_PORT = Number(arg('upstream-port', 4010));

const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
const fmt = (n) => n.toFixed(1);

async function api(path, { method = 'GET', key, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(key && { 'x-api-key': key }), ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

/** Runs `concurrency` closed-loop workers for `seconds`; returns latency stats and status counts. */
async function load(label, makePath, key) {
  const latencies = [];
  const statuses = {};
  const cache = {};
  const end = Date.now() + DURATION_S * 1000;
  let n = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (Date.now() < end) {
        const t = performance.now();
        const res = await fetch(BASE + makePath(n++), { headers: { 'x-api-key': key } });
        await res.arrayBuffer();
        latencies.push(performance.now() - t);
        statuses[res.status] = (statuses[res.status] ?? 0) + 1;
        const c = res.headers.get('x-cache') ?? '-';
        cache[c] = (cache[c] ?? 0) + 1;
      }
    }),
  );
  latencies.sort((a, b) => a - b);
  const total = latencies.length;
  return {
    label,
    requests: total,
    rps: Math.round(total / DURATION_S),
    avg: latencies.reduce((a, b) => a + b, 0) / total,
    p50: pct(latencies, 50),
    p95: pct(latencies, 95),
    p99: pct(latencies, 99),
    statuses,
    cache,
  };
}

async function main() {
  const upstream = http
    .createServer((req, res) => {
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ path: req.url, payload: 'x'.repeat(512) }));
      }, UPSTREAM_DELAY_MS);
    })
    .listen(UPSTREAM_PORT, '127.0.0.1');

  const health = await api('/health').catch(() => null);
  if (!health || health.status !== 200) {
    console.error(`Gateway not healthy at ${BASE} (is it running, with Postgres + Redis up?)`);
    process.exit(1);
  }

  const tenant = await api('/api/v1/tenants', {
    method: 'POST',
    body: { name: 'Benchmark', email: `bench-${Date.now()}@example.com`, upstreamUrl: `http://127.0.0.1:${UPSTREAM_PORT}` },
  });
  const key = tenant.body.apiKey;
  // 100k tokens/second: high enough that phases 1-2 measure gateway overhead, not throttling.
  await api('/api/v1/tenants/policy', { method: 'PATCH', key, body: { algorithm: 'TOKEN_BUCKET', maxRequests: 100000, windowSeconds: 1 } });

  console.log(`\nGateway ${BASE} | concurrency ${CONCURRENCY} | ${DURATION_S}s per phase | upstream latency ${UPSTREAM_DELAY_MS}ms\n`);

  const results = [];
  results.push(await load('1. Cache MISS (unique URLs, every request hits upstream)', (i) => `/gateway/items/${i}`, key));
  await load('(warm-up)', () => '/gateway/hot', key); // prime the cache entry
  results.push(await load('2. Cache HIT  (same URL, served from Redis)', () => '/gateway/hot', key));

  console.log('| Scenario | Requests | Req/s | avg ms | p50 ms | p95 ms | p99 ms | Status / X-Cache |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---|');
  for (const r of results) {
    console.log(
      `| ${r.label} | ${r.requests} | ${r.rps} | ${fmt(r.avg)} | ${fmt(r.p50)} | ${fmt(r.p95)} | ${fmt(r.p99)} | ${JSON.stringify(r.statuses)} ${JSON.stringify(r.cache)} |`,
    );
  }

  // Phase 3: correctness under a concurrent burst against a fresh FREE-tier tenant (10 req/min).
  const free = await api('/api/v1/tenants', {
    method: 'POST',
    body: { name: 'Burst', email: `burst-${Date.now()}@example.com`, upstreamUrl: `http://127.0.0.1:${UPSTREAM_PORT}` },
  });
  const BURST = 500;
  const t0 = performance.now();
  const burst = await Promise.all(
    Array.from({ length: BURST }, () => fetch(`${BASE}/gateway/burst`, { headers: { 'x-api-key': free.body.apiKey } }).then((r) => r.status)),
  );
  const elapsed = performance.now() - t0;
  const ok = burst.filter((s) => s === 200).length;
  const blocked = burst.filter((s) => s === 429).length;
  console.log(
    `\nRate limit burst: ${BURST} simultaneous requests, quota 10/min -> ${ok} allowed, ${blocked} blocked (429), ${BURST - ok - blocked} other, in ${fmt(elapsed)} ms.`,
  );
  console.log(ok === 10 ? 'PASS: exactly the quota was admitted (no race conditions).' : 'FAIL: admitted count differs from quota!');
  upstream.close();
  process.exit(ok === 10 ? 0 : 2);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
