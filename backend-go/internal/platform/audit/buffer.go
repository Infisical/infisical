package auditlog

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// Pods of the TypeScript backend append to and drain the same stream under the same lock, so
// these keys and the lock TTL must not change.
const (
	bufferStreamKey = "audit-log-stream"
	drainLockKey    = "audit-log-ingest:consumer-lock"
	drainLockTTL    = 60 * time.Second
)

// BufferedEntry is one entry read back from the buffer: its stream id and the entry's JSON.
type BufferedEntry struct {
	BufferEntryID string
	Data          string
}

// Buffer is the Redis stream between recording and storage. Recording appends; the storage
// domain's ingestion collects, stores, then trims.
type Buffer struct {
	logger *slog.Logger
	client redis.UniversalClient
}

func NewBuffer(logger *slog.Logger, client redis.UniversalClient) *Buffer {
	return &Buffer{logger: logger.With(slog.String("component", "audit-log-buffer")), client: client}
}

func (b *Buffer) Append(ctx context.Context, entry *Entry) error {
	data, err := json.Marshal(entry)
	if err != nil {
		return fmt.Errorf("encode audit log entry: %w", err)
	}
	if err := b.client.XAdd(ctx, &redis.XAddArgs{
		Stream: bufferStreamKey, ID: "*", Values: map[string]any{"data": string(data)},
	}).Err(); err != nil {
		return fmt.Errorf("append to audit log buffer: %w", err)
	}
	return nil
}

// Collect reads up to maxEntries of the oldest entries, batchSize per round trip. lastID is the
// stream id of the last entry read, empty when the buffer is empty.
func (b *Buffer) Collect(ctx context.Context, batchSize, maxEntries int) (entries []BufferedEntry, lastID string, err error) {
	for len(entries) < maxEntries {
		start := "-"
		if lastID != "" {
			start = "(" + lastID
		}
		batch, err := b.client.XRangeN(ctx, bufferStreamKey, start, "+", int64(batchSize)).Result()
		if err != nil {
			return nil, "", fmt.Errorf("read audit log buffer: %w", err)
		}
		for _, message := range batch {
			data, _ := message.Values["data"].(string) //nolint:errcheck // an entry without data is skipped as corrupt at ingestion
			entries = append(entries, BufferedEntry{BufferEntryID: message.ID, Data: data})
			lastID = message.ID
		}
		if len(batch) < batchSize {
			break
		}
	}
	return entries, lastID, nil
}

// TrimThrough drops every entry up to and including lastID.
func (b *Buffer) TrimThrough(ctx context.Context, lastID string) error {
	timestamp, sequence, ok := strings.Cut(lastID, "-")
	seq, err := strconv.ParseUint(sequence, 10, 64)
	if !ok || err != nil {
		return fmt.Errorf("trim audit log buffer: malformed stream id %q", lastID)
	}
	minID := timestamp + "-" + strconv.FormatUint(seq+1, 10)
	if err := b.client.XTrimMinID(ctx, bufferStreamKey, minID).Err(); err != nil {
		return fmt.Errorf("trim audit log buffer: %w", err)
	}
	return nil
}

var releaseLockScript = redis.NewScript(`
if redis.call("get", KEYS[1]) == ARGV[1] then
	return redis.call("del", KEYS[1])
end
return 0`)

// WhileHoldingDrainLock runs work if no other pod is draining. held is false when another pod
// holds the lock; work's error is returned as is.
func (b *Buffer) WhileHoldingDrainLock(ctx context.Context, work func(ctx context.Context) error) (held bool, err error) {
	token := make([]byte, 16)
	if _, err := rand.Read(token); err != nil {
		return false, fmt.Errorf("generate drain lock token: %w", err)
	}
	value := hex.EncodeToString(token)
	acquired, err := b.client.SetNX(ctx, drainLockKey, value, drainLockTTL).Result()
	if err != nil || !acquired {
		return false, nil //nolint:nilerr // an unreachable Redis is the same as a held lock: skip this drain
	}
	defer func() {
		// The request context may already be canceled; the lock must still be released.
		releaseCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if releaseErr := releaseLockScript.Run(releaseCtx, b.client, []string{drainLockKey}, value).Err(); releaseErr != nil {
			b.logger.WarnContext(ctx, "audit-log: failed to release the drain lock; it expires on its own", slog.Any("error", releaseErr))
		}
	}()
	return true, work(ctx)
}
