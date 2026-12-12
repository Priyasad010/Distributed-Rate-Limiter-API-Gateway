/**
 * Atomic Token Bucket.
 *
 * Why Lua: a client-side GET -> compute -> SET lets two concurrent requests read the same
 * token count and both spend it. Redis runs a script as a single uninterruptible unit, so the
 * read-refill-spend-write cycle can never interleave with another request.
 *
 * KEYS[1] bucket hash {tokens, ts}
 * ARGV[1] capacity | ARGV[2] window seconds (time to refill a full bucket)
 * ARGV[3] optional "now" in ms (tests); otherwise Redis TIME is used so every app instance
 *         shares one clock.
 * Returns {allowed, remainingTokens, retryAfterMs, resetMs}
 */
export const TOKEN_BUCKET_LUA = `
local capacity = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2]) * 1000
local now = tonumber(ARGV[3])
if not now or now <= 0 then
  local t = redis.call('TIME')
  now = t[1] * 1000 + math.floor(t[2] / 1000)
end

local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil or ts == nil then
  tokens = capacity
  ts = now
end

local elapsed = math.max(0, now - ts)
-- multiply before dividing: avoids 6000 * (10/60000) = 0.99999... float drift
tokens = math.min(capacity, tokens + (elapsed * capacity) / windowMs)

local allowed = 0
-- 1e-9 absorbs float drift from accumulated fractional refills
if tokens >= 1 - 1e-9 then
  tokens = math.max(0, tokens - 1)
  allowed = 1
end

redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], windowMs)

local retryMs = 0
if allowed == 0 then
  retryMs = math.ceil(((1 - tokens) * windowMs) / capacity)
end
local resetMs = math.ceil(((capacity - tokens) * windowMs) / capacity)
return {allowed, math.floor(tokens), retryMs, resetMs}
`;
