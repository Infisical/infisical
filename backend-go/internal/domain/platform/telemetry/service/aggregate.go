package service

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
)

// Aggregated events are buffered in Redis, one stream ("shard") per event type and bucket, and a
// cron folds each shard into one "<event> aggregated" event per actor, org and breakdown value.
//
// A range of a shard is published under ids derived from the range, and its last id is stored
// before publishing. A run that dies before trimming is followed by one that publishes exactly
// that range again, so PostHog sees the same uuids and drops the duplicates.
const (
	bucketCount = 30

	streamPageSize       = 1_000
	distinctPayloadsHeld = 5_000
	// rangeCeiling is the most entries published as one range; a fuller shard drains in several.
	rangeCeiling     = 50_000
	streamMaxEntries = 100_000
	// streamRetention is how long a PostHog outage can last before buffered events are lost.
	streamRetention = time.Hour
	// shardKeyTTL reaps shards the cron stops visiting; it must stay above streamRetention.
	shardKeyTTL       = 2 * time.Hour
	bucketConcurrency = 4

	// refusalsBeforeHalt refusals in a row with no range delivered in between mean PostHog is down:
	// the run stops starting new ranges.
	refusalsBeforeHalt = 3
	// rangeMaxRefusedRuns is how many runs may have a range permanently refused, while delivering
	// other ranges, before the range is dropped so it stops blocking its shard.
	rangeMaxRefusedRuns = 5
	// PostHog discards an event over 1 MB without reporting an error.
	eventSizeWarnBytes = 512 * 1024
	// flushGrace is how far past the run's deadline an upload may still finish. It has to stay
	// under the cron's margin before the next fire.
	flushGrace = 10 * time.Second
)

var aggregatedEventIDNamespace = uuid.MustParse("b8c18b9f-79c8-4c8b-8a88-27c30fc54979")

type DropReason string

const (
	DropReasonRetention   DropReason = "retention"
	DropReasonUnparseable DropReason = "unparseable"
	DropReasonRejected    DropReason = "rejected"
)

// StreamEntry is one buffered event.
type StreamEntry struct {
	ID      string
	Payload string
}

// Streams is the Redis stream access the buffer needs. Every call goes to the primary.
type Streams interface {
	// Add appends the payload, caps the stream at about maxLen entries and refreshes its expiry.
	Add(ctx context.Context, key, payload string, maxLen int64, ttl time.Duration) error
	// Range returns up to count entries between start and end (XRANGE bounds).
	Range(ctx context.Context, key, start, end string, count int64) ([]StreamEntry, error)
	// TrimBefore removes the entries older than minID and returns how many.
	TrimBefore(ctx context.Context, key, minID string) (int64, error)
	Len(ctx context.Context, key string) (int64, error)
}

// RangeState is the key-value access the drain uses to remember the range being published.
type RangeState interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	SetExpiry(ctx context.Context, key string, expiry time.Duration) (bool, error)
	DeleteItem(ctx context.Context, key string) (int64, error)
	// DeleteItemIfValue deletes the key only while it still holds value.
	DeleteItemIfValue(ctx context.Context, key, value string) (bool, error)
	IncrementBy(ctx context.Context, key string, value int64) (int64, error)
}

// RangeEvent is one event of a range. ID and Timestamp are a function of the range, so a replay
// sends the same event.
type RangeEvent struct {
	ID         string
	Name       string
	DistinctID string
	Properties map[string]any
	Timestamp  time.Time
	Groups     map[string]string
}

// RangeBatch collects what one range publishes. Each range gets its own, so an error from Send is
// about that range and nothing else.
type RangeBatch interface {
	Capture(event RangeEvent)
	GroupIdentify(groupType, groupKey, distinctID string, properties map[string]any)
	// Send uploads everything collected and returns once PostHog has answered. An error that
	// reports Permanent() is one no retry can fix.
	Send(ctx context.Context) error
}

type RangePublisher interface {
	NewRangeBatch() RangeBatch
}

// Metrics reports the buffer's limits.
type Metrics interface {
	Enabled() bool
	ProductAnalyticsPublished(ctx context.Context, eventType string, count int)
	ProductAnalyticsDropped(ctx context.Context, eventType string, reason DropReason, count int)
	ProductAnalyticsBacklog(ctx context.Context, eventType string, backlog int64)
}

// BucketForDistinctID is the shard a distinct ID's events are buffered in. An ID always maps to
// the same bucket, or it would produce one aggregated event per shard.
func BucketForDistinctID(distinctID string) string {
	sum := sha256.Sum256([]byte(distinctID))
	return bucketName(int(binary.BigEndian.Uint32(sum[:4]) % bucketCount))
}

func bucketName(index int) string { return fmt.Sprintf("bucket-%02d", index) }

func streamKey(eventType, bucket string) string {
	return "telemetry-agg-stream:" + eventType + ":" + bucket
}

func publishingKey(eventType, bucket string) string {
	return "telemetry-agg-publishing:" + eventType + ":" + bucket
}

func attemptsKey(eventType, bucket string) string {
	return "telemetry-agg-publish-attempts:" + eventType + ":" + bucket
}

func (s *Service) buffer(ctx context.Context, event Event, properties map[string]any) {
	payload, err := json.Marshal(bufferedEvent{
		DistinctID: event.DistinctID, Event: string(event.Name), Properties: properties,
		OrganizationID: event.OrganizationID, OrganizationName: event.OrganizationName,
	})
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to encode aggregated product analytics event", slog.String("event", string(event.Name)), slog.Any("error", err))
		return
	}
	key := streamKey(string(event.Name), BucketForDistinctID(event.DistinctID))
	if err := s.deps.Streams.Add(ctx, key, string(payload), streamMaxEntries, shardKeyTTL); err != nil {
		s.logger.ErrorContext(ctx, "Failed to buffer aggregated product analytics event", slog.String("event", string(event.Name)), slog.Any("error", err))
	}
}

type refusedRange struct {
	eventType, bucket, endID string
	collected                int
	permanent                bool
}

// errRangeTimedOut means the run had to stop before PostHog confirmed the upload.
var errRangeTimedOut = errors.New("PostHog did not confirm the upload before the run had to stop")

// rangeRefusedError means PostHog did not accept a batch of the range.
type rangeRefusedError struct {
	cause error
	refusedRange
}

func (e *rangeRefusedError) Error() string {
	return "PostHog did not accept a batch from this range: " + e.cause.Error()
}
func (e *rangeRefusedError) Unwrap() error { return e.cause }

// aggregationRun is the state the shards drained together share.
type aggregationRun struct {
	deadline time.Time // zero: no deadline

	mu                    sync.Mutex
	orgsIdentifyAttempted map[string]bool
	refused               []refusedRange
	timedOut              int
	delivered             int
	refusalsSinceDelivery int
	halted                bool
	shardsLeftUndrained   int
}

func (r *aggregationRun) mustStop(now time.Time) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.halted || (!r.deadline.IsZero() && !now.Before(r.deadline)) {
		r.shardsLeftUndrained++
		return true
	}
	return false
}

func (r *aggregationRun) firstIdentifyAttempt(orgID string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.orgsIdentifyAttempted[orgID] {
		return false
	}
	r.orgsIdentifyAttempted[orgID] = true
	return true
}

// ProcessAggregatedEvents drains every shard. It returns an error when a range was not delivered,
// so the cron retries. A refused range stops only its own shard; the run stops starting new ranges
// at deadline (zero for none) or once refusals pile up with nothing accepted. Every shard still
// gets its age trim and expiry refresh.
func (s *Service) ProcessAggregatedEvents(ctx context.Context, deadline time.Time) error {
	if s.deps.RangePublisher == nil {
		return nil
	}
	run := &aggregationRun{deadline: deadline, orgsIdentifyAttempted: map[string]bool{}}

	for _, eventType := range models.AggregatedEvents {
		s.drainEventType(ctx, string(eventType), run)
	}

	if len(run.refused) > 0 && run.delivered > 0 {
		s.recordRefusedRuns(ctx, run.refused)
	}
	if len(run.refused) > 0 || run.timedOut > 0 {
		cause := "PostHog did not accept or confirm some batches"
		if run.halted {
			cause = "PostHog refused several batches in a row, so the run stopped early"
		}
		return fmt.Errorf("product analytics aggregation could not publish every shard: %s [refused=%d] [timedOut=%d] [delivered=%d] [shardsLeftUndrained=%d]. The events stay buffered and are published by a later run, unless they first age past the retention window",
			cause, len(run.refused), run.timedOut, run.delivered, run.shardsLeftUndrained)
	}
	if run.shardsLeftUndrained > 0 {
		s.logger.WarnContext(ctx, "Product analytics aggregation ran out of time and left shards for the next run", slog.Int("shards", run.shardsLeftUndrained))
	}
	return nil
}

func (s *Service) drainEventType(ctx context.Context, eventType string, run *aggregationRun) {
	var mu sync.Mutex
	var totalPublished int
	var totalExpired int64

	// Uploads are most of a run, so the shards drained together upload in parallel.
	for first := 0; first < bucketCount; first += bucketConcurrency {
		var wg sync.WaitGroup
		for index := first; index < min(first+bucketConcurrency, bucketCount); index++ {
			wg.Add(1)
			go func(bucket string) {
				defer wg.Done()
				published, expired := s.processBucket(ctx, eventType, bucket, run)
				mu.Lock()
				totalPublished += published
				totalExpired += expired
				mu.Unlock()
			}(bucketName(index))
		}
		wg.Wait()
	}

	s.logger.InfoContext(ctx, "Completed processing aggregated product analytics events", slog.String("event", eventType), slog.Int("events", totalPublished))
	if totalExpired > 0 {
		s.logger.WarnContext(ctx, "Product analytics aggregation dropped events that aged past the retention window before they could be published",
			slog.String("event", eventType), slog.Int64("events", totalExpired), slog.Duration("retention", streamRetention))
	}
}

func (s *Service) processBucket(ctx context.Context, eventType, bucket string, run *aggregationRun) (published int, expired int64) {
	key := streamKey(eventType, bucket)
	log := s.logger.With(slog.String("event", eventType), slog.String("bucket", bucket))

	if _, err := s.deps.RangeState.SetExpiry(ctx, key, shardKeyTTL); err != nil {
		log.ErrorContext(ctx, "Failed to refresh key expiry on shard", slog.Any("error", err))
	}

	// The age trim runs before the drain and outside its error handling, so a failing publish still ages entries out.
	expired, err := s.deps.Streams.TrimBefore(ctx, key, strconv.FormatInt(s.now().Add(-streamRetention).UnixMilli(), 10)+"-0")
	if err != nil {
		log.ErrorContext(ctx, "Failed to apply retention trim to shard", slog.Any("error", err))
		expired = 0
	}
	s.deps.Metrics.ProductAnalyticsDropped(ctx, eventType, DropReasonRetention, int(expired))

	stoppedEarly := false
	for {
		if run.mustStop(s.now()) {
			stoppedEarly = true
			break
		}
		result, err := s.drainRange(ctx, eventType, bucket, run)
		if err != nil {
			stoppedEarly = true
			s.noteUndelivered(ctx, run, err)
			log.ErrorContext(ctx, "Failed to process shard", slog.Any("error", err))
			break
		}
		published += result.published
		if result.delivered {
			run.mu.Lock()
			run.delivered++
			run.refusalsSinceDelivery = 0
			run.mu.Unlock()
		}
		if !result.hasMore {
			break
		}
	}

	// Redis drops the oldest entries of a full shard at write time and reports nothing. A shard can
	// only have been full if it hit the ceiling or was not drained, so only those pay for the XLEN.
	held := int64(published)
	if held < streamMaxEntries && (stoppedEarly || published >= rangeCeiling) {
		left, err := s.deps.Streams.Len(ctx, key)
		if err != nil {
			log.ErrorContext(ctx, "Failed to measure shard", slog.Any("error", err))
		}
		held += left
	}
	if held >= streamMaxEntries {
		log.WarnContext(ctx, "Product analytics shard was at its entry cap: older events were likely dropped before they could be published",
			slog.Int64("held", held), slog.Int("cap", streamMaxEntries))
	}
	return published, expired
}

func (s *Service) noteUndelivered(ctx context.Context, run *aggregationRun, err error) {
	run.mu.Lock()
	defer run.mu.Unlock()
	var refused *rangeRefusedError
	switch {
	case errors.As(err, &refused):
		run.refused = append(run.refused, refused.refusedRange)
		run.refusalsSinceDelivery++
		if !run.halted && run.refusalsSinceDelivery >= refusalsBeforeHalt {
			run.halted = true
			s.logger.WarnContext(ctx, "Product analytics aggregation stopped starting new shards after PostHog refused several in a row with none accepted in between",
				slog.Int("refusals", run.refusalsSinceDelivery))
		}
	case errors.Is(err, errRangeTimedOut):
		run.timedOut++
	}
}

type foldedRange struct {
	groups    *groupSet
	collected int
	folded    int
	lastID    string
}

// foldShard pages through the shard up to endID ("" for the newest entry) and folds it as it
// reads. Most events repeat an earlier one byte for byte, so identical payloads are counted and
// each distinct one is parsed once. Only the aggregates are kept, never the events.
func (s *Service) foldShard(ctx context.Context, key, eventType, bucket, endID string) (foldedRange, error) {
	result := foldedRange{groups: newGroupSet()}
	occurrences := map[string]int{}
	var payloads []string

	foldCounted := func() {
		for _, payload := range payloads {
			event, err := decodeBufferedEvent(payload)
			if err != nil {
				s.logger.ErrorContext(ctx, "Skipping unparseable telemetry event", slog.String("event", eventType), slog.String("bucket", bucket), slog.Any("error", err))
				continue
			}
			result.groups.fold(models.Event(eventType), event, occurrences[payload])
			result.folded += occurrences[payload]
		}
		clear(occurrences)
		payloads = payloads[:0]
	}

	end := "+"
	if endID != "" {
		end = endID
	}
	for result.collected < rangeCeiling {
		pageSize := min(streamPageSize, rangeCeiling-result.collected)
		start := "-"
		if result.lastID != "" {
			start = "(" + result.lastID
		}
		page, err := s.deps.Streams.Range(ctx, key, start, end, int64(pageSize))
		if err != nil {
			return foldedRange{}, fmt.Errorf("read shard %s: %w", key, err)
		}
		if len(page) == 0 {
			break
		}
		for _, entry := range page {
			if entry.Payload == "" {
				continue
			}
			if occurrences[entry.Payload] == 0 {
				payloads = append(payloads, entry.Payload)
			}
			occurrences[entry.Payload]++
		}
		result.collected += len(page)
		result.lastID = page[len(page)-1].ID

		if len(payloads) >= distinctPayloadsHeld {
			foldCounted()
		}
		if len(page) < pageSize {
			break
		}
	}
	foldCounted()

	if result.collected >= rangeCeiling {
		s.logger.WarnContext(ctx, "Product analytics aggregation hit the collection ceiling: the shard is backing up",
			slog.String("event", eventType), slog.String("bucket", bucket), slog.Int("collected", result.collected), slog.Int("ceiling", rangeCeiling), slog.Int("maxLen", streamMaxEntries))
	}
	s.deps.Metrics.ProductAnalyticsDropped(ctx, eventType, DropReasonUnparseable, result.collected-result.folded)
	return result, nil
}

type rangeResult struct {
	published int
	hasMore   bool
	delivered bool
}

func (s *Service) drainRange(ctx context.Context, eventType, bucket string, run *aggregationRun) (rangeResult, error) {
	key, publishing, attempts := streamKey(eventType, bucket), publishingKey(eventType, bucket), attemptsKey(eventType, bucket)

	interruptedEndID, err := s.deps.RangeState.GetItem(ctx, publishing)
	if err != nil {
		return rangeResult{}, fmt.Errorf("read range marker: %w", err)
	}
	folded, err := s.foldShard(ctx, key, eventType, bucket, interruptedEndID)
	if err != nil {
		return rangeResult{}, err
	}

	if folded.collected == 0 {
		if interruptedEndID != "" {
			// The interrupted range aged out; what came after it is a new range.
			if _, err := s.deps.RangeState.DeleteItemIfValue(ctx, publishing, interruptedEndID); err != nil {
				return rangeResult{}, fmt.Errorf("clear range marker: %w", err)
			}
			if _, err := s.deps.RangeState.DeleteItem(ctx, attempts); err != nil {
				return rangeResult{}, fmt.Errorf("clear refusal count: %w", err)
			}
			return rangeResult{hasMore: true}, nil
		}
		s.deps.Metrics.ProductAnalyticsBacklog(ctx, eventType, 0)
		return rangeResult{}, nil
	}

	endID := interruptedEndID
	if endID == "" {
		endID = folded.lastID
		if err := s.deps.RangeState.SetItemWithExpiry(ctx, publishing, shardKeyTTL, endID); err != nil {
			return rangeResult{}, fmt.Errorf("store range marker: %w", err)
		}
	}

	batch := s.deps.RangePublisher.NewRangeBatch()
	s.collectRange(ctx, batch, eventType, folded.groups, key, endID, run)

	sendCtx := ctx
	if !run.deadline.IsZero() {
		var cancel context.CancelFunc
		sendCtx, cancel = context.WithDeadline(ctx, run.deadline.Add(flushGrace))
		defer cancel()
	}
	if err := batch.Send(sendCtx); err != nil {
		if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
			return rangeResult{}, errRangeTimedOut
		}
		var refusal interface{ Permanent() bool }
		permanent := errors.As(err, &refusal) && refusal.Permanent()
		return rangeResult{}, &rangeRefusedError{cause: err, refusedRange: refusedRange{
			eventType: eventType, bucket: bucket, endID: endID, collected: folded.collected, permanent: permanent,
		}}
	}

	if _, err := s.deps.Streams.TrimBefore(ctx, key, nextStreamID(endID)); err != nil {
		return rangeResult{}, fmt.Errorf("trim published range: %w", err)
	}
	// Only if it is still ours: a run that outlived its window may find a later run's range recorded here.
	if _, err := s.deps.RangeState.DeleteItemIfValue(ctx, publishing, endID); err != nil {
		return rangeResult{}, fmt.Errorf("clear range marker: %w", err)
	}
	if interruptedEndID != "" {
		if _, err := s.deps.RangeState.DeleteItem(ctx, attempts); err != nil {
			return rangeResult{}, fmt.Errorf("clear refusal count: %w", err)
		}
	}

	s.deps.Metrics.ProductAnalyticsPublished(ctx, eventType, folded.folded)
	if s.deps.Metrics.Enabled() {
		// The XLEN is bought solely for this metric, so instances that export nothing skip it.
		if backlog, err := s.deps.Streams.Len(ctx, key); err != nil {
			s.logger.ErrorContext(ctx, "Failed to measure backlog on shard", slog.String("event", eventType), slog.String("bucket", bucket), slog.Any("error", err))
		} else {
			s.deps.Metrics.ProductAnalyticsBacklog(ctx, eventType, backlog)
		}
	}
	return rangeResult{published: folded.folded, hasMore: interruptedEndID != "" || folded.collected >= rangeCeiling, delivered: true}, nil
}

// nextStreamID is the smallest id after id, which makes a MINID trim remove id itself.
func nextStreamID(id string) string {
	ms, seq, _ := strings.Cut(id, "-")
	n, _ := strconv.ParseUint(seq, 10, 64)
	return ms + "-" + strconv.FormatUint(n+1, 10)
}

func (s *Service) collectRange(ctx context.Context, batch RangeBatch, eventType string, groups *groupSet, key, endID string, run *aggregationRun) {
	instanceID := s.cachedInstanceID(ctx)
	ms, _, _ := strings.Cut(endID, "-")
	endMillis, _ := strconv.ParseInt(ms, 10, 64)
	timestamp := time.UnixMilli(endMillis).UTC()

	for _, group := range groups.order {
		if group.organizationID != "" && run.firstIdentifyAttempt(group.organizationID) {
			first, err := s.deps.KeyStore.SetItemWithExpiryNX(ctx, groupIdentifyKey(group.organizationID), groupIdentifyTTL, "1")
			if err != nil {
				s.logger.ErrorContext(ctx, "Failed to identify PostHog organization", slog.Any("error", err))
			} else if first {
				batch.GroupIdentify("organization", group.organizationID, group.distinctID, s.orgGroupProperties(ctx, group.organizationID, group.organizationName))
			}
		}

		properties := group.properties
		properties["count"] = group.count
		if group.secretsByChannel != nil {
			properties["numberOfSecretsByChannel"] = group.secretsByChannel
		}
		for dimension, value := range group.breakdownValues {
			properties[dimension] = value
		}
		var orgGroups map[string]string
		if group.organizationID != "" {
			properties["orgId"] = group.organizationID
			orgGroups = map[string]string{"organization": group.organizationID}
		}
		if instanceID != "" {
			properties["instanceId"] = instanceID
		}

		if encoded, err := json.Marshal(properties); err == nil && len(encoded) >= eventSizeWarnBytes {
			s.logger.WarnContext(ctx, "Product analytics aggregated event is large: PostHog discards events over 1 MB without reporting an error",
				slog.String("event", eventType), slog.Int("bytes", len(encoded)), slog.String("distinctId", group.distinctID), slog.Int("events", group.count))
		}

		batch.Capture(RangeEvent{
			ID:         uuid.NewSHA1(aggregatedEventIDNamespace, []byte(key+"|"+endID+"|"+group.key)).String(),
			Name:       eventType + " aggregated",
			DistinctID: group.distinctID, Properties: properties, Timestamp: timestamp, Groups: orgGroups,
		})
	}
}

// recordRefusedRuns counts a permanent refusal in a run that delivered other ranges, which shows
// PostHog was up and this range is what it rejects. The range is dropped in the run whose own
// attempt reached the limit, never without trying it.
func (s *Service) recordRefusedRuns(ctx context.Context, refused []refusedRange) {
	for _, r := range refused {
		if !r.permanent || r.endID == "" {
			continue
		}
		if err := s.countRefusedRun(ctx, r); err != nil {
			s.logger.ErrorContext(ctx, "Failed to count a refused range", slog.String("event", r.eventType), slog.String("bucket", r.bucket), slog.Any("error", err))
		}
	}
}

func (s *Service) countRefusedRun(ctx context.Context, r refusedRange) error {
	attempts := attemptsKey(r.eventType, r.bucket)
	refusedRuns, err := s.deps.RangeState.IncrementBy(ctx, attempts, 1)
	if err != nil {
		return err
	}
	if _, err := s.deps.RangeState.SetExpiry(ctx, attempts, shardKeyTTL); err != nil {
		return err
	}
	if refusedRuns < rangeMaxRefusedRuns {
		return nil
	}
	if _, err := s.deps.Streams.TrimBefore(ctx, streamKey(r.eventType, r.bucket), nextStreamID(r.endID)); err != nil {
		return err
	}
	if _, err := s.deps.RangeState.DeleteItemIfValue(ctx, publishingKey(r.eventType, r.bucket), r.endID); err != nil {
		return err
	}
	if _, err := s.deps.RangeState.DeleteItem(ctx, attempts); err != nil {
		return err
	}
	s.deps.Metrics.ProductAnalyticsDropped(ctx, r.eventType, DropReasonRejected, r.collected)
	s.logger.ErrorContext(ctx, "Product analytics aggregation dropped a range PostHog rejected as invalid in every run that published other shards, to let the shard drain",
		slog.String("event", r.eventType), slog.String("bucket", r.bucket), slog.Int("events", r.collected), slog.String("rangeEnd", r.endID), slog.Int64("refusedRuns", refusedRuns))
	return nil
}
