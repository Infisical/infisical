package keystore

// Lua scripts copied from backend/src/keystore/keystore.ts. Each runs as one atomic step on the primary.
const (
	deleteIfValueScript = `
    if redis.call("GET", KEYS[1]) == ARGV[1] then
      return redis.call("DEL", KEYS[1])
    end
    return 0
  `

	incrementAndRefreshExpiryIfUnderLimitScript = `
    local count = redis.call("INCR", KEYS[1])
    if count > tonumber(ARGV[1]) then
      redis.call("DECR", KEYS[1])
      return -1
    end
    redis.call("EXPIRE", KEYS[1], ARGV[2])
    return count
  `

	incrementByIfUnderLimitWithFixedExpiryScript = `
    local current = tonumber(redis.call("GET", KEYS[1]) or "0")
    local value = tonumber(ARGV[1])
    if current + value > tonumber(ARGV[2]) then
      return -1
    end
    local total = redis.call("INCRBY", KEYS[1], value)
    if redis.call("TTL", KEYS[1]) == -1 then
      redis.call("EXPIRE", KEYS[1], ARGV[3])
    end
    return total
  `

	incrementByWithFixedExpiryScript = `
    local total = redis.call("INCRBY", KEYS[1], ARGV[1])
    if redis.call("TTL", KEYS[1]) == -1 then
      redis.call("EXPIRE", KEYS[1], ARGV[2])
    end
    return total
  `

	decrementOrDeleteScript = `
    local current = redis.call("GET", KEYS[1])
    if not current or tonumber(current) <= 1 then
      redis.call("DEL", KEYS[1])
      return 0
    end
    return redis.call("DECR", KEYS[1])
  `

	decrementIfExistsScript = `
    if redis.call("EXISTS", KEYS[1]) == 0 then
      return false
    end
    return redis.call("DECR", KEYS[1])
  `

	claimLeastLoadedScript = `
    local ttl = tonumber(ARGV[#ARGV])
    local bestIdx = 0
    local bestTotal = nil
    for i = 1, #KEYS do
      local reserved = tonumber(redis.call("GET", KEYS[i]) or "0")
      local total = tonumber(ARGV[i]) + reserved
      -- strict less-than, so ties fall to the caller's order (pre-shuffled for a random tie-break)
      if bestTotal == nil or total < bestTotal then
        bestTotal = total
        bestIdx = i
      end
    end
    if bestIdx == 0 then return 0 end
    -- Set the expiry only on the first increment. Refreshing it on every claim means a busy key
    -- never elapses, so a crashed pod's leaked reservations would stay counted indefinitely.
    if redis.call("INCR", KEYS[bestIdx]) == 1 then
      redis.call("EXPIRE", KEYS[bestIdx], ttl)
    end
    return bestIdx
  `

	incrementWithExpiryScript = `
    local v = redis.call('INCRBY', KEYS[1], ARGV[1])
    redis.call('EXPIRE', KEYS[1], ARGV[2])
    return v
  `

	incrementSeededWithExpiryScript = `
    local v = redis.call('INCR', KEYS[1])
    if v == 1 then
      v = redis.call('INCRBY', KEYS[1], ARGV[1])
    end
    redis.call('EXPIRE', KEYS[1], ARGV[2])
    return v
  `

	probeDistinctMemberScript = `
    local isNew = redis.call('PFADD', KEYS[1], ARGV[1])
    redis.call('EXPIRE', KEYS[1], ARGV[2])
    return isNew
  `

	indexedItemUpsertScript = `
    redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])

    if ARGV[5] == '1' then
      redis.call('ZADD', KEYS[1], ARGV[4], ARGV[1])
    else
      redis.call('ZREM', KEYS[1], ARGV[1])
    end

    redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[6])

    if redis.call('ZCARD', KEYS[1]) == 0 then
      redis.call('DEL', KEYS[1])
    else
      local current = redis.call('TTL', KEYS[1])
      local wanted = tonumber(ARGV[3])
      if current < 0 or current < wanted then
        redis.call('EXPIRE', KEYS[1], wanted)
      end
    end

    return 1
  `

	deleteIndexedItemsScript = `
    for i = 1, #ARGV do
      redis.call('ZREM', KEYS[1], ARGV[i])
    end
    for i = 2, #KEYS do
      redis.call('DEL', KEYS[i])
    end
    if redis.call('ZCARD', KEYS[1]) == 0 then
      redis.call('DEL', KEYS[1])
    end
    return 1
  `

	claimSortedSetSlotScript = `
    redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[1])
    if not redis.call("ZSCORE", KEYS[1], ARGV[4]) and redis.call("ZCARD", KEYS[1]) >= tonumber(ARGV[2]) then
      return 0
    end
    redis.call("ZADD", KEYS[1], ARGV[3], ARGV[4])
    redis.call("EXPIRE", KEYS[1], ARGV[5])
    return 1
  `
)
