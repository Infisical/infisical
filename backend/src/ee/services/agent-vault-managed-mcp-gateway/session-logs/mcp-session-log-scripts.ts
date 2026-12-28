import {
  MCP_SESSION_LOG_CHUNK_RECORD_OVERHEAD_BYTES,
  MCP_SESSION_LOG_ROW_OVERHEAD_BYTES
} from "./mcp-session-log-constants";

// Every script takes the same keys, all under the {av-mcp-log} hash tag:
// KEYS[1] rows stream, KEYS[2] meta hash, KEYS[3] session bytes, KEYS[4] org bytes, KEYS[5] global bytes, KEYS[6] index.
// A stream entry holds `r` (the record's JSON without ts and seq) and `t` (the record's time in ms). The index scores
// each session by the arrival time of its oldest buffered row; its member is "<sessionId>:<orgId>:<proxyId>".
// The meta hash keeps nextSeq and, while a batch is claimed, its last entry id (pLastId), chunk id (pChunkId) and
// first seq (pSeq). Byte counters are plain keys that expire an hour after they were created; every subtraction stops
// at zero, so a counter that drifted can never read full for longer than that.
const PRELUDE = `
local ROW_OVERHEAD = ${MCP_SESSION_LOG_ROW_OVERHEAD_BYTES}

local function field(fields, name)
  for i = 1, #fields, 2 do
    if fields[i] == name then return fields[i + 1] end
  end
  return ""
end

local function idMs(id)
  return tonumber(string.match(id, "^(%d+)"))
end

local function subtract(key, n)
  if n <= 0 or redis.call("EXISTS", key) == 0 then return end
  if redis.call("DECRBY", key, n) <= 0 then redis.call("DEL", key) end
end

local function deleteEntries(rowsKey, entries)
  local cost = 0
  local ids = {}
  for i = 1, #entries do
    cost = cost + string.len(field(entries[i][2], "r")) + ROW_OVERHEAD
    ids[#ids + 1] = entries[i][1]
    if #ids == 500 then
      redis.call("XDEL", rowsKey, unpack(ids))
      ids = {}
    end
  end
  if #ids > 0 then redis.call("XDEL", rowsKey, unpack(ids)) end
  return cost
end

local function refreshIndex(rowsKey, indexKey, member, ttl)
  local first = redis.call("XRANGE", rowsKey, "-", "+", "COUNT", 1)
  if #first == 0 then
    redis.call("ZREM", indexKey, member)
    redis.call("DEL", rowsKey)
  else
    redis.call("ZADD", indexKey, idMs(first[1][1]), member)
    redis.call("EXPIRE", indexKey, ttl)
  end
end

local function release(entries, member, ttl)
  local cost = deleteEntries(KEYS[1], entries)
  subtract(KEYS[3], cost)
  subtract(KEYS[4], cost)
  subtract(KEYS[5], cost)
  refreshIndex(KEYS[1], KEYS[6], member, ttl)
end

-- The rows that arrived before the cutoff. A claimed batch holding any of them is returned whole and unclaimed, so
-- none of its rows can ship under another chunk id.
local function takeExpired(cutoff)
  local entries = redis.call("XRANGE", KEYS[1], "-", string.format("%d", cutoff - 1))
  local pendingLast = redis.call("HGET", KEYS[2], "pLastId")
  if #entries > 0 and pendingLast then
    local pending = redis.call("XRANGE", KEYS[1], "-", pendingLast)
    if #pending > #entries then entries = pending end
    redis.call("HDEL", KEYS[2], "pLastId", "pChunkId", "pSeq")
  end
  return entries
end
`;

// ARGV: row JSON, row time ms, session cap, org cap, global cap, index member, idle ttl s, counter ttl s, flush trigger
// rows, flush trigger bytes, cutoff ms. Returns {0, cap, expired} when a cap refuses the row, else {1, 1 if the session
// just reached a flush trigger else 0, expired}. `expired` is how many of the session's rows that arrived before the
// cutoff it deleted first: the sweep does the same, but a session that keeps writing must stay bounded without it.
export const ADMIT_SCRIPT = `${PRELUDE}
local idleTtl = tonumber(ARGV[7])
local expired = takeExpired(tonumber(ARGV[11]))
if #expired > 0 then release(expired, ARGV[6], idleTtl) end

local row = ARGV[1]
local cost = string.len(row) + ROW_OVERHEAD
local held = {}
local caps = { "session", "org", "global" }
for i = 1, 3 do
  held[i] = tonumber(redis.call("GET", KEYS[i + 2]) or "0")
  if held[i] + cost > tonumber(ARGV[i + 2]) then return { 0, caps[i], #expired } end
end

local counterTtl = tonumber(ARGV[8])
for i = 1, 3 do
  redis.call("SET", KEYS[i + 2], 0, "EX", counterTtl, "NX")
  redis.call("INCRBY", KEYS[i + 2], cost)
end

local id = redis.call("XADD", KEYS[1], "*", "r", row, "t", ARGV[2])
redis.call("EXPIRE", KEYS[1], idleTtl)
redis.call("HSETNX", KEYS[2], "nextSeq", 0)
redis.call("EXPIRE", KEYS[2], idleTtl)
redis.call("ZADD", KEYS[6], "NX", idMs(id), ARGV[6])
redis.call("EXPIRE", KEYS[6], idleTtl)

local triggerBytes = tonumber(ARGV[10])
local reached = redis.call("XLEN", KEYS[1]) == tonumber(ARGV[9])
  or (held[1] < triggerBytes and held[1] + cost >= triggerBytes)
return { 1, reached and 1 or 0, #expired }
`;

// ARGV: max rows, max plaintext bytes, max span ms, chunk id tail ("7xxx-yxxx-xxxxxxxxxxxx"), idle ttl s.
// Returns {} when the session has no rows, else {chunkId, firstSeq, more, r1, t1, r2, t2, ...}. A batch already
// claimed and not committed is returned again unchanged (same rows, same chunk id), so a retried upload reseals
// exactly what the first attempt sealed. `more` is 1 when rows past this batch are waiting.
export const CLAIM_BATCH_SCRIPT = `${PRELUDE}
local function reply(chunkId, seq, more, entries, n)
  local out = { chunkId, tostring(seq), more }
  for i = 1, n do
    out[#out + 1] = field(entries[i][2], "r")
    out[#out + 1] = field(entries[i][2], "t")
  end
  return out
end

if redis.call("TTL", KEYS[2]) < 0 then redis.call("EXPIRE", KEYS[2], tonumber(ARGV[5])) end

local pendingLast = redis.call("HGET", KEYS[2], "pLastId")
if pendingLast then
  local pending = redis.call("XRANGE", KEYS[1], "-", pendingLast)
  if #pending > 0 then
    local seq = redis.call("HGET", KEYS[2], "pSeq")
    return reply(redis.call("HGET", KEYS[2], "pChunkId"), seq, 1, pending, #pending)
  end
  redis.call("HDEL", KEYS[2], "pLastId", "pChunkId", "pSeq")
end

local maxRows = tonumber(ARGV[1])
local maxBytes = tonumber(ARGV[2])
local maxSpan = tonumber(ARGV[3])
local entries = redis.call("XRANGE", KEYS[1], "-", "+", "COUNT", maxRows + 1)
if #entries == 0 then return {} end

local n, bytes, minT, maxT = 0, 2, nil, nil
for i = 1, math.min(#entries, maxRows) do
  local size = string.len(field(entries[i][2], "r")) + ${MCP_SESSION_LOG_CHUNK_RECORD_OVERHEAD_BYTES} + 1
  local t = tonumber(field(entries[i][2], "t"))
  local lo = minT and math.min(minT, t) or t
  local hi = maxT and math.max(maxT, t) or t
  if n > 0 and (bytes + size > maxBytes or hi - lo > maxSpan) then break end
  n, bytes, minT, maxT = i, bytes + size, lo, hi
end

local hex = string.format("%06x%06x", math.floor(maxT / 16777216), maxT % 16777216)
local chunkId = string.sub(hex, 1, 8) .. "-" .. string.sub(hex, 9, 12) .. "-" .. ARGV[4]
local seq = tonumber(redis.call("HGET", KEYS[2], "nextSeq") or "0")
redis.call("HSET", KEYS[2], "pLastId", entries[n][1], "pChunkId", chunkId, "pSeq", seq, "nextSeq", seq + n)
redis.call("EXPIRE", KEYS[2], tonumber(ARGV[5]))
return reply(chunkId, seq, n < #entries and 1 or 0, entries, n)
`;

// ARGV: chunk id, index member, idle ttl s. Deletes the claimed batch only when its chunk id is still the claimed one,
// and subtracts the bytes of the entries it actually deleted. Returns 1 when it committed, 0 when another run had.
export const COMMIT_SCRIPT = `${PRELUDE}
if redis.call("HGET", KEYS[2], "pChunkId") ~= ARGV[1] then return 0 end
local pending = redis.call("XRANGE", KEYS[1], "-", redis.call("HGET", KEYS[2], "pLastId"))
redis.call("HDEL", KEYS[2], "pLastId", "pChunkId", "pSeq")
release(pending, ARGV[2], tonumber(ARGV[3]))
return 1
`;

// ARGV: index member, cutoff ms (0 drops every row), idle ttl s. Deletes the rows that arrived before the cutoff, with
// any claimed batch that holds one of them. Returns how many rows it deleted.
export const DROP_SCRIPT = `${PRELUDE}
local cutoff = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local entries
if cutoff == 0 then
  entries = redis.call("XRANGE", KEYS[1], "-", "+")
  redis.call("HDEL", KEYS[2], "pLastId", "pChunkId", "pSeq")
else
  entries = takeExpired(cutoff)
end
release(entries, ARGV[1], ttl)
return #entries
`;

// Returns the arrival time (ms) of the oldest buffered row across every session, or nil when nothing is buffered.
export const OLDEST_ROW_SCRIPT = `
local first = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
return first[2]
`;
