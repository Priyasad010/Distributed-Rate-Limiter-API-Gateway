import { BadGatewayException, BadRequestException, GatewayTimeoutException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { AuthenticatedTenant } from '../auth/auth.types';
import { ProxyRequest, ProxyService } from './proxy.service';

const tenant = (id = 't1', upstreamUrl = 'http://up.test/api'): AuthenticatedTenant => ({
  id, name: 'T', tier: 'FREE', upstreamUrl, apiKeyId: 'k',
});
const req = (over: Partial<ProxyRequest> = {}): ProxyRequest => ({
  method: 'GET', upstreamPath: '/posts?limit=5', headers: {}, ...over,
});
const upstreamReply = (body: string, init: ResponseInit = {}) =>
  new Response(body, { status: 200, headers: { 'content-type': 'application/json' }, ...init });

function setup() {
  const store = new Map<string, string>();
  const redis = {
    client: {
      get: jest.fn(async (k: string) => store.get(k) ?? null),
      set: jest.fn(async (k: string, v: string) => void store.set(k, v)),
    },
  };
  const config = { get: (_k: string, d: unknown) => d } as unknown as ConfigService;
  const service = new ProxyService(redis as unknown as RedisService, config);
  return { service, redis, store };
}

describe('ProxyService', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
  });
  afterEach(() => jest.restoreAllMocks());

  it('forwards to upstream base + path + query and reports MISS then HIT without a 2nd upstream call', async () => {
    fetchSpy.mockImplementation(async () => upstreamReply('{"a":1}'));
    const { service } = setup();

    const first = await service.forward(tenant(), req());
    expect(first.cache).toBe('MISS');
    expect(first.body.toString()).toBe('{"a":1}');
    expect(String(fetchSpy.mock.calls[0]![0])).toBe('http://up.test/api/posts?limit=5');

    const second = await service.forward(tenant(), req());
    expect(second.cache).toBe('HIT');
    expect(second.body.toString()).toBe('{"a":1}');
    expect(second.headers['content-type']).toBe('application/json');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('keys the cache by query string', async () => {
    fetchSpy.mockImplementation(async () => upstreamReply('x'));
    const { service } = setup();
    await service.forward(tenant(), req({ upstreamPath: '/p?page=1' }));
    const other = await service.forward(tenant(), req({ upstreamPath: '/p?page=2' }));
    expect(other.cache).toBe('MISS');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('never shares cache entries across tenants or across Authorization values', async () => {
    fetchSpy.mockImplementation(async () => upstreamReply('x'));
    const { service } = setup();
    await service.forward(tenant('t1'), req());
    expect((await service.forward(tenant('t2'), req())).cache).toBe('MISS');
    await service.forward(tenant('t1'), req({ headers: { authorization: 'Bearer a' } }));
    expect((await service.forward(tenant('t1'), req({ headers: { authorization: 'Bearer b' } }))).cache).toBe('MISS');
  });

  it('bypasses the cache for non-GET methods and forwards the body', async () => {
    fetchSpy.mockImplementation(async () => upstreamReply('{}', { status: 201 }));
    const { service, redis } = setup();
    const res = await service.forward(tenant(), req({ method: 'POST', body: '{"x":1}' }));
    expect(res).toMatchObject({ status: 201, cache: 'BYPASS' });
    expect(fetchSpy.mock.calls[0]![1]).toMatchObject({ method: 'POST', body: '{"x":1}' });
    expect(redis.client.set).not.toHaveBeenCalled();
  });

  it('does not cache errors, no-store/private responses, or responses that set cookies', async () => {
    const { service, redis } = setup();
    fetchSpy.mockImplementation(async () => upstreamReply('e', { status: 500 }));
    await service.forward(tenant(), req({ upstreamPath: '/a' }));
    fetchSpy.mockImplementation(async () => upstreamReply('n', { headers: { 'cache-control': 'no-store' } }));
    await service.forward(tenant(), req({ upstreamPath: '/b' }));
    fetchSpy.mockImplementation(async () => upstreamReply('c', { headers: { 'set-cookie': 'sid=1' } }));
    const cookie = await service.forward(tenant(), req({ upstreamPath: '/c' }));
    expect(redis.client.set).not.toHaveBeenCalled();
    expect(cookie.headers['set-cookie']).toBeUndefined(); // cookies are not passed through
  });

  it('strips x-api-key and hop-by-hop headers but keeps Authorization', async () => {
    fetchSpy.mockImplementation(async () => upstreamReply('x'));
    const { service } = setup();
    await service.forward(tenant(), req({
      headers: { 'x-api-key': 'gw_live_secret', host: 'gateway', connection: 'keep-alive', authorization: 'Bearer u', accept: 'application/json' },
    }));
    const sent = fetchSpy.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(sent['x-api-key']).toBeUndefined();
    expect(sent.host).toBeUndefined();
    expect(sent.connection).toBeUndefined();
    expect(sent.authorization).toBe('Bearer u');
    expect(sent.accept).toBe('application/json');
  });

  it('honours request Cache-Control: no-cache by refreshing the entry', async () => {
    fetchSpy.mockImplementation(async () => upstreamReply('x'));
    const { service } = setup();
    await service.forward(tenant(), req());
    const refreshed = await service.forward(tenant(), req({ headers: { 'cache-control': 'no-cache' } }));
    expect(refreshed.cache).toBe('MISS');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('refuses paths that escape the upstream origin', async () => {
    const { service } = setup();
    // 'http://up.test' + '@evil.com' would make evil.com the host (userinfo trick).
    await expect(service.forward(tenant('t1', 'http://up.test'), req({ upstreamPath: '@evil.com/x' }))).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps timeouts to 504 and connection failures to 502', async () => {
    const { service } = setup();
    fetchSpy.mockRejectedValueOnce(Object.assign(new Error('t'), { name: 'TimeoutError' }));
    await expect(service.forward(tenant(), req())).rejects.toBeInstanceOf(GatewayTimeoutException);
    fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(service.forward(tenant(), req())).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('still serves the request when Redis is down', async () => {
    fetchSpy.mockImplementation(async () => upstreamReply('ok'));
    const { service, redis } = setup();
    redis.client.get.mockRejectedValue(new Error('down'));
    redis.client.set.mockRejectedValue(new Error('down'));
    const res = await service.forward(tenant(), req());
    expect(res).toMatchObject({ status: 200, cache: 'MISS' });
  });
});
