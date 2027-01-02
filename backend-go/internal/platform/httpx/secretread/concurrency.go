package secretread

import (
	"container/list"
	"fmt"
	"log/slog"
	"net/http"
	"sync"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	maxRememberedSizes = 10_000
	orgShareOfBudget   = 0.25
	refusalMessage     = "This request could not be completed. Please retry"
)

// ConcurrencyConfig holds the SECRET_READ_* settings of the concurrency limit.
type ConcurrencyConfig struct {
	Mode Mode
	// MemoryLimit is what the budget is sized from; see DetectMemoryLimit.
	MemoryLimit MemoryLimit
	// HeapBaselineBytes and HeapReserveBytes are kept free of secret reads.
	HeapBaselineBytes  int64
	HeapReserveBytes   int64
	PeakBytesPerSecret int64
	// DefaultSecretWeight is the estimate for a read whose size key was never seen.
	DefaultSecretWeight int
	// MultiTenant is true where the rate limiter runs (Infisical Cloud in
	// production). There, one root organization may hold at most a quarter of the budget.
	MultiTenant bool
}

// Concurrency is the per-instance limit on secrets held in memory by list requests.
// Nothing waits: a read that finds no room is refused at once (enforce) or reported (observe).
type Concurrency struct {
	mode          Mode
	logger        *slog.Logger
	metrics       Metrics
	capacity      int
	orgCapacity   int
	defaultWeight int
	refusalLogs   logThrottle

	mu        sync.Mutex
	used      int
	peakUsed  int
	usedByOrg map[string]int
	// sizes remembers the last reported size per size key, least recently reported first.
	sizes     map[string]*list.Element
	sizeOrder *list.List
}

type rememberedSize struct {
	key         string
	secretCount int
}

// NewConcurrency sizes the budget. In enforce mode it fails when the memory
// limit leaves no room for even one secret; observe mode warns and then reports every read.
func NewConcurrency(logger *slog.Logger, metrics Metrics, cfg *ConcurrencyConfig) (*Concurrency, error) {
	c := &Concurrency{
		mode: cfg.Mode, logger: logger, metrics: metrics, defaultWeight: cfg.DefaultSecretWeight,
		usedByOrg: map[string]int{}, sizes: map[string]*list.Element{}, sizeOrder: list.New(),
	}
	if cfg.Mode == ModeOff {
		return c, nil
	}

	limit := cfg.MemoryLimit
	available := limit.Bytes - cfg.HeapBaselineBytes - cfg.HeapReserveBytes
	if budget := available / cfg.PeakBytesPerSecret; available > 0 && budget >= 1 {
		c.capacity = int(budget)
		//nolint:sloglint // built at start-up, outside any request
		logger.Info(fmt.Sprintf("secretReadConcurrencyLimit: secret list requests can hold %d secrets in memory at once, sized from the %s", c.capacity, limit.Name),
			slog.Int64("memoryLimit", limit.Bytes))
	} else {
		problem := fmt.Sprintf("the %s (%d bytes) leaves no room for secret list requests after SECRET_READ_HEAP_BASELINE_BYTES (%d) and SECRET_READ_HEAP_RESERVE_BYTES (%d). %s or lower those values",
			limit.Name, limit.Bytes, cfg.HeapBaselineBytes, cfg.HeapReserveBytes, limit.Remedy)
		if cfg.Mode == ModeEnforce {
			return nil, fmt.Errorf("SECRET_READ_CONCURRENCY_LIMIT_MODE is enforce, but %s", problem)
		}
		//nolint:sloglint // built at start-up, outside any request
		logger.Warn("secretReadConcurrencyLimit: " + problem + ". Until then every secret list request is reported as one the limit would refuse, and enforce mode would not start")
	}
	if cfg.MultiTenant && c.capacity > 0 {
		c.orgCapacity = max(1, int(float64(c.capacity)*orgShareOfBudget))
	}
	return c, nil
}

// Capacity, Used and TakePeakUsed feed the read budget gauges.
func (c *Concurrency) Capacity() int { return c.capacity }

func (c *Concurrency) Used() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.used
}

// TakePeakUsed returns the highest Used since the previous call and resets it,
// so only the metrics exporter may call it.
func (c *Concurrency) TakePeakUsed() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	peak := c.peakUsed
	c.peakUsed = c.used
	return peak
}

// Read is one admitted read. Release must be called exactly when the read's
// secrets are no longer held, normally with defer.
type Read struct {
	limiter *Concurrency
	caller  Caller
	w       http.ResponseWriter
	sizeKey string

	estimate       int
	estimateSource EstimateSource
	held           int
	refusalSeen    bool
	released       bool
	reported       bool
	reportedSize   int
}

func toWeight(secretCount int) int { return max(1, secretCount) }

// fits caps the weight at the capacity for the check only: a read larger than
// the whole capacity is let in when nothing else is held, and then keeps every
// other read out until it finishes. Without the cap it could never run, and the
// retry the 503 asks for would never succeed.
func fits(capacity, used, weight, alreadyHeld int) bool {
	return capacity > 0 && used-alreadyHeld+min(weight, capacity) <= capacity
}

// fullBucket returns the bucket without room for weight, "" when it fits. Callers hold c.mu.
func (c *Concurrency) fullBucket(orgID string, weight, alreadyHeld int) Bucket {
	if orgID != "" && c.orgCapacity > 0 && !fits(c.orgCapacity, c.usedByOrg[orgID], weight, alreadyHeld) {
		return BucketReadBudgetOrgShare
	}
	if !fits(c.capacity, c.used, weight, alreadyHeld) {
		return BucketReadBudget
	}
	return ""
}

// hold adds delta to the counters. Callers hold c.mu.
func (c *Concurrency) hold(orgID string, delta int) {
	c.used += delta
	c.peakUsed = max(c.peakUsed, c.used)
	if orgID == "" || c.orgCapacity == 0 {
		return
	}
	if orgUsed := c.usedByOrg[orgID] + delta; orgUsed > 0 {
		c.usedByOrg[orgID] = orgUsed
	} else {
		delete(c.usedByOrg, orgID)
	}
}

// refuse reports a read with no room and, in enforce mode, returns the 503. Callers hold c.mu.
func (c *Concurrency) refuse(r *Read, bucket Bucket, weight int) error {
	enforced := c.mode == ModeEnforce
	if c.refusalLogs.allow(string(bucket)) {
		verb := "would have refused"
		if enforced {
			verb = "refused"
		}
		attrs := []any{
			slog.String("bucket", string(bucket)), slog.String("orgId", r.caller.RootOrgID), slog.Int("weight", weight),
			slog.Int("used", c.used), slog.Int("capacity", c.capacity),
		}
		if c.orgCapacity > 0 {
			attrs = append(attrs, slog.Int("orgUsed", c.usedByOrg[r.caller.RootOrgID]), slog.Int("orgCapacity", c.orgCapacity))
		}
		//nolint:sloglint // a Read outlives no request but does not carry its context
		c.logger.Warn("secretReadConcurrencyLimit: "+verb+" a secret list request", attrs...)
	}
	outcome := OutcomeWouldRefuse
	if enforced {
		outcome = OutcomeRefused
	}
	c.metrics.LimitExceeded(bucket, outcome, r.caller.PlanSlug)
	if bucket == BucketReadBudgetOrgShare && weight > c.orgCapacity {
		c.metrics.OversizedOrgShare(outcome, r.caller.PlanSlug)
	}
	if !enforced {
		return nil
	}
	if r.w != nil {
		r.w.Header().Set("Retry-After", "1")
	}
	return &errutil.Error{Name: "ServerBusy", Status: http.StatusServiceUnavailable, Message: refusalMessage}
}

// Acquire admits a read on an estimate, since its size is unknown until it runs:
// the size sizeKey had last time on this instance, else the default weight. Build
// sizeKey from what decides the result's size (project and request parameters),
// never the actor. w may be nil when there is no HTTP response to set Retry-After on.
//
// On error the read was refused and nothing is held.
func (c *Concurrency) Acquire(caller Caller, w http.ResponseWriter, sizeKey string) (*Read, error) {
	r := &Read{limiter: c, caller: caller, w: w, sizeKey: sizeKey}
	if c.mode == ModeOff {
		return r, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()

	r.estimate, r.estimateSource = c.defaultWeight, EstimateDefault
	if remembered, ok := c.sizes[sizeKey]; ok && sizeKey != "" {
		r.estimate, r.estimateSource = sizeIn(remembered).secretCount, EstimateLastKnown
	}
	r.held = toWeight(r.estimate)

	if bucket := c.fullBucket(caller.RootOrgID, r.held, 0); bucket != "" {
		r.refusalSeen = true
		if err := c.refuse(r, bucket, r.held); err != nil {
			return nil, err
		}
	}
	c.hold(caller.RootOrgID, r.held)
	return r, nil
}

// ReportSize tells the limit how many secrets the read holds. Call it as soon as
// the count is known and whenever it changes, before the expensive work that
// follows (decryption, reference expansion). A read that turns out larger than
// the room left is refused here; the caller must stop and return the error.
func (r *Read) ReportSize(secretCount int) error {
	c := r.limiter
	if c.mode == ModeOff {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if r.released {
		return nil
	}
	r.reported, r.reportedSize = true, secretCount
	next := toWeight(secretCount)
	// Observe mode records one refusal per request, as enforce mode would refuse it only once.
	if !r.refusalSeen && next > r.held {
		if bucket := c.fullBucket(r.caller.RootOrgID, next, r.held); bucket != "" {
			r.refusalSeen = true
			if err := c.refuse(r, bucket, next); err != nil {
				return err
			}
		}
	}
	c.hold(r.caller.RootOrgID, next-r.held)
	r.held = next
	return nil
}

// Release frees what the read holds and remembers its size for the next read with the same size key.
func (r *Read) Release() {
	c := r.limiter
	if c.mode == ModeOff {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if r.released {
		return
	}
	r.released = true
	c.hold(r.caller.RootOrgID, -r.held)
	if !r.reported {
		return
	}
	if r.sizeKey != "" {
		c.rememberSize(r.sizeKey, r.reportedSize)
	}
	c.metrics.ReadSize(r.reportedSize, r.estimate, r.estimateSource)
}

func (c *Concurrency) rememberSize(sizeKey string, secretCount int) {
	if existing, ok := c.sizes[sizeKey]; ok {
		c.sizeOrder.Remove(existing)
	}
	c.sizes[sizeKey] = c.sizeOrder.PushBack(rememberedSize{key: sizeKey, secretCount: secretCount})
	if c.sizeOrder.Len() > maxRememberedSizes {
		oldest := c.sizeOrder.Front()
		c.sizeOrder.Remove(oldest)
		delete(c.sizes, sizeIn(oldest).key)
	}
}

func sizeIn(element *list.Element) rememberedSize {
	return element.Value.(rememberedSize) //nolint:errcheck // sizeOrder only ever holds rememberedSize
}
