/**
 * Atomic Sliding Window Log: every accepted request is a ZSET member scored by its timestamp.
 * Trim + count + insert happen in one script, so the limit is exact under concurrency.
 *
 * KEYS[1] sorted set
 * ARGV[1] limit | ARGV[2] window seconds | ARGV[3] unique member id
 * ARGV[4] optional "now" in ms (tests); otherwise Redis TIME.
 * Returns {allowed, remaining, retryAfterMs, resetMs}
 */
export const SLIDING_WINDOW_LUA = `
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2]) * 1000
local now = tonumber(ARGV[4])
if not now or now <= 0 then
  local t = redis.call('TIME')
  now = t[1] * 1000 + math.floor(t[2] / 1000)
end

redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - windowMs)
local count = redis.call('ZCARD', KEYS[1])

local allowed = 0
if count < limit then
  redis.call('ZADD', KEYS[1], now, ARGV[3])
  redis.call('PEXPIRE', KEYS[1], windowMs)
  count = count + 1
  allowed = 1
end

local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local resetMs = windowMs
if oldest[2] then
  resetMs = math.max(0, tonumber(oldest[2]) + windowMs - now)
end
local retryMs = 0
if allowed == 0 then
  retryMs = resetMs
end
return {allowed, limit - count, retryMs, resetMs}
`;
