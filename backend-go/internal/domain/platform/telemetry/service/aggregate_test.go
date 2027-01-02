package service_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/platform/telemetry/service"
)

// fakeRedis is the streams and range state of the buffer. Entry ids are "<ms>-<seq>".
type fakeRedis struct {
	mu      sync.Mutex
	clockMs int64
	seq     uint64
	streams map[string][]service.StreamEntry
	items   map[string]string
}

func newFakeRedis(now time.Time) *fakeRedis {
	return &fakeRedis{clockMs: now.UnixMilli(), streams: map[string][]service.StreamEntry{}, items: map[string]string{}}
}

func idLess(a, b string) bool {
	am, as, _ := strings.Cut(a, "-")
	bm, bs, _ := strings.Cut(b, "-")
	x, _ := strconv.ParseInt(am, 10, 64)
	y, _ := strconv.ParseInt(bm, 10, 64)
	if x != y {
		return x < y
	}
	p, _ := strconv.ParseUint(as, 10, 64)
	q, _ := strconv.ParseUint(bs, 10, 64)
	return p < q
}

func (r *fakeRedis) Add(_ context.Context, key, payload string, _ int64, _ time.Duration) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.seq++
	r.streams[key] = append(r.streams[key], service.StreamEntry{ID: fmt.Sprintf("%d-%d", r.clockMs, r.seq), Payload: payload})
	return nil
}

func (r *fakeRedis) Range(_ context.Context, key, start, end string, count int64) ([]service.StreamEntry, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var page []service.StreamEntry
	for _, entry := range r.streams[key] {
		if after, exclusive := strings.CutPrefix(start, "("); exclusive && !idLess(after, entry.ID) {
			continue
		}
		if end != "+" && idLess(end, entry.ID) {
			continue
		}
		page = append(page, entry)
		if int64(len(page)) == count {
			break
		}
	}
	return page, nil
}

func (r *fakeRedis) TrimBefore(_ context.Context, key, minID string) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var kept []service.StreamEntry
	for _, entry := range r.streams[key] {
		if !idLess(entry.ID, minID) {
			kept = append(kept, entry)
		}
	}
	removed := len(r.streams[key]) - len(kept)
	r.streams[key] = kept
	return int64(removed), nil
}

func (r *fakeRedis) Len(_ context.Context, key string) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return int64(len(r.streams[key])), nil
}

func (r *fakeRedis) GetItem(_ context.Context, key string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.items[key], nil
}

func (r *fakeRedis) SetItemWithExpiry(_ context.Context, key string, _ time.Duration, value string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.items[key] = value
	return nil
}

func (r *fakeRedis) SetExpiry(context.Context, string, time.Duration) (bool, error) { return true, nil }

func (r *fakeRedis) DeleteItem(_ context.Context, key string) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.items, key)
	return 1, nil
}

func (r *fakeRedis) DeleteItemIfValue(_ context.Context, key, value string) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.items[key] != value {
		return false, nil
	}
	delete(r.items, key)
	return true, nil
}

func (r *fakeRedis) IncrementBy(_ context.Context, key string, value int64) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	n, _ := strconv.ParseInt(r.items[key], 10, 64)
	r.items[key] = strconv.FormatInt(n+value, 10)
	return n + value, nil
}

func (r *fakeRedis) buffered() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	total := 0
	for _, entries := range r.streams {
		total += len(entries)
	}
	return total
}

type refusal struct{ permanent bool }

func (refusal) Error() string     { return "refused" }
func (r refusal) Permanent() bool { return r.permanent }

// fakeRanges delivers a range unless refuse returns an error for its events.
type fakeRanges struct {
	mu         sync.Mutex
	delivered  []service.RangeEvent
	identified []string
	refuse     func(events []service.RangeEvent) error
}

type fakeBatch struct {
	ranges     *fakeRanges
	events     []service.RangeEvent
	identified []string
}

func (p *fakeRanges) NewRangeBatch() service.RangeBatch { return &fakeBatch{ranges: p} }
func (b *fakeBatch) Capture(event service.RangeEvent)   { b.events = append(b.events, event) }
func (b *fakeBatch) GroupIdentify(_, groupKey, _ string, _ map[string]any) {
	b.identified = append(b.identified, groupKey)
}

func (b *fakeBatch) Send(context.Context) error {
	b.ranges.mu.Lock()
	defer b.ranges.mu.Unlock()
	if b.ranges.refuse != nil {
		if err := b.ranges.refuse(b.events); err != nil {
			return err
		}
	}
	b.ranges.delivered = append(b.ranges.delivered, b.events...)
	b.ranges.identified = append(b.ranges.identified, b.identified...)
	return nil
}

type recordedMetrics struct {
	mu        sync.Mutex
	published map[string]int
	dropped   map[service.DropReason]int
}

func (m *recordedMetrics) Enabled() bool { return true }
func (m *recordedMetrics) ProductAnalyticsPublished(_ context.Context, eventType string, count int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.published[eventType] += count
}
func (m *recordedMetrics) ProductAnalyticsDropped(_ context.Context, _ string, reason service.DropReason, count int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.dropped[reason] += count
}
func (m *recordedMetrics) ProductAnalyticsBacklog(context.Context, string, int64) {}

type aggregationHarness struct {
	svc     *service.Service
	redis   *fakeRedis
	ranges  *fakeRanges
	metrics *recordedMetrics
}

func newAggregation(t *testing.T) *aggregationHarness {
	t.Helper()
	h := &aggregationHarness{
		redis: newFakeRedis(time.Now()), ranges: &fakeRanges{},
		metrics: &recordedMetrics{published: map[string]int{}, dropped: map[service.DropReason]int{}},
	}
	h.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Publisher: &fakePublisher{}, RangePublisher: h.ranges, Streams: h.redis, RangeState: h.redis, Metrics: h.metrics,
		KeyStore: &fakeKeyStore{counters: map[string]int64{}, markers: map[string]bool{}},
		Orgs:     fakeOrgs{}, Instance: fakeInstance{"cloud"}, Config: service.Config{IsCloud: true},
	})
	return h
}

func (h *aggregationHarness) send(name models.Event, distinctID, orgID string, properties map[string]any) {
	h.svc.Send(context.Background(), service.Event{Name: name, DistinctID: distinctID, OrganizationID: orgID, Properties: properties})
}

func TestBucketForDistinctID_IsStableAndWithinRange(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 2000; i++ {
		id := "identity-" + strconv.Itoa(i)
		bucket := service.BucketForDistinctID(id)
		if bucket != service.BucketForDistinctID(id) {
			t.Fatalf("bucket of %s changed", id)
		}
		seen[bucket] = true
	}
	if len(seen) != 30 || !seen["bucket-00"] || !seen["bucket-29"] {
		t.Fatalf("buckets used = %d", len(seen))
	}
}

func TestAggregation_FoldsPerActorAndOrg(t *testing.T) {
	h := newAggregation(t)
	for i := 0; i < 3; i++ {
		h.send(models.EventSecretPulled, "identity-1", "org-1", map[string]any{"numberOfSecrets": 2, "environment": "prod", "channel": "cli"})
	}
	h.send(models.EventSecretPulled, "identity-1", "org-1", map[string]any{"numberOfSecrets": 5, "environment": "dev", "channel": "k8s-operator"})
	h.send(models.EventSecretPulled, "identity-2", "org-1", map[string]any{"numberOfSecrets": 1, "environment": "prod"})

	if err := h.svc.ProcessAggregatedEvents(context.Background(), time.Time{}); err != nil {
		t.Fatal(err)
	}
	if len(h.ranges.delivered) != 2 || h.redis.buffered() != 0 {
		t.Fatalf("delivered %d, still buffered %d", len(h.ranges.delivered), h.redis.buffered())
	}
	sort.Slice(h.ranges.delivered, func(i, j int) bool { return h.ranges.delivered[i].DistinctID < h.ranges.delivered[j].DistinctID })
	first := h.ranges.delivered[0]
	if first.Name != "secrets pulled aggregated" || first.Groups["organization"] != "org-1" || first.Properties["orgId"] != "org-1" {
		t.Fatalf("event = %+v", first)
	}
	if first.Properties["count"] != 4 || first.Properties["numberOfSecrets"] != float64(11) {
		t.Fatalf("count %v, numberOfSecrets %v", first.Properties["count"], first.Properties["numberOfSecrets"])
	}
	environments := first.Properties["environment"].(map[string]int)
	if environments["prod"] != 3 || environments["dev"] != 1 {
		t.Fatalf("environment = %v", environments)
	}
	byChannel := first.Properties["numberOfSecretsByChannel"].(map[string]float64)
	if byChannel["cli"] != 6 || byChannel["k8s-operator"] != 5 {
		t.Fatalf("numberOfSecretsByChannel = %v", byChannel)
	}
	if unknown := h.ranges.delivered[1].Properties["numberOfSecretsByChannel"].(map[string]float64)["unknown"]; unknown != 1 {
		t.Fatalf("secrets with no channel = %v", unknown)
	}
	// One org, identified once for the whole run.
	if len(h.ranges.identified) != 1 || h.ranges.identified[0] != "org-1" {
		t.Fatalf("identified = %v", h.ranges.identified)
	}
	if h.metrics.published["secrets pulled"] != 5 {
		t.Fatalf("published metric = %v", h.metrics.published)
	}
}

func TestAggregation_BreakdownDimensionsSplitGroups(t *testing.T) {
	h := newAggregation(t)
	h.send(models.EventIssueCert, "identity-1", "org-1", map[string]any{"projectId": "p1", "enrollmentType": "api", "operation": "issue"})
	h.send(models.EventIssueCert, "identity-1", "org-1", map[string]any{"projectId": "p1", "enrollmentType": "api", "operation": "issue"})
	h.send(models.EventIssueCert, "identity-1", "org-1", map[string]any{"projectId": "p2", "enrollmentType": "acme", "operation": "issue"})

	if err := h.svc.ProcessAggregatedEvents(context.Background(), time.Time{}); err != nil {
		t.Fatal(err)
	}
	if len(h.ranges.delivered) != 2 {
		t.Fatalf("delivered = %d", len(h.ranges.delivered))
	}
	counts := map[string]any{}
	for _, event := range h.ranges.delivered {
		counts[event.Properties["projectId"].(string)] = event.Properties["count"]
	}
	if counts["p1"] != 2 || counts["p2"] != 1 {
		t.Fatalf("counts by project = %v", counts)
	}
}

func TestAggregation_RefusedRangeStaysBufferedAndReplaysTheSameEvents(t *testing.T) {
	h := newAggregation(t)
	h.send(models.EventMachineIdentityLogin, "identity-1", "org-1", map[string]any{"authMethod": "universal-auth"})

	var attempts [][]service.RangeEvent
	h.ranges.refuse = func(events []service.RangeEvent) error {
		attempts = append(attempts, events)
		return refusal{permanent: false}
	}
	if err := h.svc.ProcessAggregatedEvents(context.Background(), time.Time{}); err == nil {
		t.Fatal("a refused range must fail the run so the cron retries")
	}
	if h.redis.buffered() != 1 || len(h.ranges.delivered) != 0 {
		t.Fatalf("buffered %d, delivered %d", h.redis.buffered(), len(h.ranges.delivered))
	}

	// Events that arrive after the refusal are not folded into the interrupted range.
	h.send(models.EventMachineIdentityLogin, "identity-1", "org-1", map[string]any{"authMethod": "universal-auth"})
	h.ranges.refuse = nil
	if err := h.svc.ProcessAggregatedEvents(context.Background(), time.Time{}); err != nil {
		t.Fatal(err)
	}
	if len(h.ranges.delivered) != 2 || h.redis.buffered() != 0 {
		t.Fatalf("delivered %d, buffered %d", len(h.ranges.delivered), h.redis.buffered())
	}
	replay, refused := h.ranges.delivered[0], attempts[0][0]
	if replay.ID != refused.ID || !replay.Timestamp.Equal(refused.Timestamp) || replay.Properties["count"] != 1 {
		t.Fatalf("replay = %+v, refused = %+v", replay, refused)
	}
	if h.ranges.delivered[1].ID == replay.ID {
		t.Fatal("the later range reused the interrupted range's id")
	}
}

func TestAggregation_HaltsAfterConsecutiveRefusals(t *testing.T) {
	h := newAggregation(t)
	for i := 0; i < 200; i++ {
		h.send(models.EventSecretPulled, "identity-"+strconv.Itoa(i), "org-1", map[string]any{"numberOfSecrets": 1})
	}
	attempts := 0
	h.ranges.refuse = func([]service.RangeEvent) error {
		attempts++
		return errors.New("connection refused")
	}
	if err := h.svc.ProcessAggregatedEvents(context.Background(), time.Time{}); err == nil {
		t.Fatal("expected the run to fail")
	}
	// The four shards of the first round were already uploading when the third refusal arrived.
	if attempts > 4 {
		t.Fatalf("ranges attempted after PostHog went down = %d", attempts)
	}
	if h.redis.buffered() != 200 {
		t.Fatalf("buffered = %d", h.redis.buffered())
	}
}

func TestAggregation_DropsARangeRejectedInFiveRunsThatDeliveredOthers(t *testing.T) {
	h := newAggregation(t)
	h.ranges.refuse = func(events []service.RangeEvent) error {
		if events[0].DistinctID == "poison" {
			return refusal{permanent: true}
		}
		return nil
	}
	for run := 1; run <= 5; run++ {
		if run == 1 {
			h.send(models.EventCmekEncrypt, "poison", "org-1", nil)
		}
		h.send(models.EventCmekDecrypt, "healthy", "org-1", nil)
		if err := h.svc.ProcessAggregatedEvents(context.Background(), time.Time{}); err == nil {
			t.Fatalf("run %d: expected the refused range to fail the run", run)
		}
		want := 1
		if run == 5 {
			want = 0
		}
		if h.redis.buffered() != want {
			t.Fatalf("run %d: buffered = %d, want %d", run, h.redis.buffered(), want)
		}
	}
	if h.metrics.dropped[service.DropReasonRejected] != 1 {
		t.Fatalf("dropped = %v", h.metrics.dropped)
	}
}

func TestAggregation_RefusalIsNotCountedWhenNothingElseDelivered(t *testing.T) {
	h := newAggregation(t)
	h.send(models.EventCmekEncrypt, "poison", "org-1", nil)
	h.ranges.refuse = func([]service.RangeEvent) error { return refusal{permanent: true} }
	for run := 0; run < 8; run++ {
		_ = h.svc.ProcessAggregatedEvents(context.Background(), time.Time{})
	}
	if h.redis.buffered() != 1 {
		t.Fatal("a range was dropped although no run proved PostHog was up")
	}
}

func TestAggregation_RetentionTrimDropsOldEntries(t *testing.T) {
	h := newAggregation(t)
	h.redis.clockMs = time.Now().Add(-2 * time.Hour).UnixMilli()
	h.send(models.EventSignCert, "identity-1", "org-1", nil)
	h.redis.clockMs = time.Now().UnixMilli()
	h.send(models.EventSignCert, "identity-1", "org-1", nil)

	if err := h.svc.ProcessAggregatedEvents(context.Background(), time.Time{}); err != nil {
		t.Fatal(err)
	}
	if len(h.ranges.delivered) != 1 || h.ranges.delivered[0].Properties["count"] != 1 {
		t.Fatalf("delivered = %+v", h.ranges.delivered)
	}
	if h.metrics.dropped[service.DropReasonRetention] != 1 {
		t.Fatalf("dropped = %v", h.metrics.dropped)
	}
}

func TestAggregation_PastDeadlineStartsNoRange(t *testing.T) {
	h := newAggregation(t)
	h.send(models.EventSignCert, "identity-1", "org-1", nil)
	if err := h.svc.ProcessAggregatedEvents(context.Background(), time.Now().Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if len(h.ranges.delivered) != 0 || h.redis.buffered() != 1 {
		t.Fatalf("delivered %d, buffered %d", len(h.ranges.delivered), h.redis.buffered())
	}
}

func TestAggregation_UnparseablePayloadIsSkippedAndCounted(t *testing.T) {
	h := newAggregation(t)
	h.send(models.EventSignCert, "identity-1", "org-1", nil)
	key := "telemetry-agg-stream:" + string(models.EventSignCert) + ":" + service.BucketForDistinctID("identity-1")
	_ = h.redis.Add(context.Background(), key, "{not json", 0, 0)

	if err := h.svc.ProcessAggregatedEvents(context.Background(), time.Time{}); err != nil {
		t.Fatal(err)
	}
	if len(h.ranges.delivered) != 1 || h.redis.buffered() != 0 || h.metrics.dropped[service.DropReasonUnparseable] != 1 {
		t.Fatalf("delivered %d, buffered %d, dropped %v", len(h.ranges.delivered), h.redis.buffered(), h.metrics.dropped)
	}
}
