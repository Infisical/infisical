package secretread

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

var discard = slog.New(slog.NewTextHandler(io.Discard, nil))

type exceeded struct {
	bucket  Bucket
	outcome Outcome
	plan    string
}

type readSize struct {
	count, estimate int
	source          EstimateSource
}

type recorder struct {
	exceeded       []exceeded
	oversized      []Outcome
	sizes          []readSize
	usage          []int64
	budgetExceeded []int64
}

func (r *recorder) LimitExceeded(b Bucket, o Outcome, plan string) {
	r.exceeded = append(r.exceeded, exceeded{b, o, plan})
}
func (r *recorder) OversizedOrgShare(o Outcome, _ string) { r.oversized = append(r.oversized, o) }
func (r *recorder) ReadSize(count, estimate int, source EstimateSource) {
	r.sizes = append(r.sizes, readSize{count, estimate, source})
}
func (r *recorder) OrgBudgetUsage(used int64, _ string) { r.usage = append(r.usage, used) }
func (r *recorder) OrgBudgetExceeded(exceeded int64, _ string) {
	r.budgetExceeded = append(r.budgetExceeded, exceeded)
}

const mib = 1024 * 1024

// newLimit builds a limit with room for capacity secrets and a default weight of 10.
func newLimit(t *testing.T, mode Mode, capacity int, multiTenant bool) (*Concurrency, *recorder) {
	t.Helper()
	metrics := &recorder{}
	limit, err := NewConcurrency(discard, metrics, &ConcurrencyConfig{
		Mode:              mode,
		MemoryLimit:       MemoryLimit{Bytes: 2*mib + int64(capacity)*1024, Name: "container memory limit", Remedy: "Raise the container's memory limit"},
		HeapBaselineBytes: mib, HeapReserveBytes: mib, PeakBytesPerSecret: 1024,
		DefaultSecretWeight: 10, MultiTenant: multiTenant,
	})
	require.NoError(t, err)
	return limit, metrics
}

func requireBusy(t *testing.T, err error) {
	t.Helper()
	var domainErr *errutil.Error
	require.ErrorAs(t, err, &domainErr)
	require.Equal(t, http.StatusServiceUnavailable, domainErr.Status)
	require.Equal(t, "ServerBusy", domainErr.Name)
	require.Equal(t, "This request could not be completed. Please retry", domainErr.Message)
}

func TestNewConcurrency_SizesTheBudgetFromTheMemoryLimit(t *testing.T) {
	limit, _ := newLimit(t, ModeEnforce, 40, false)
	require.Equal(t, 40, limit.Capacity())
	require.Zero(t, limit.Used())
}

func TestNewConcurrency_EnforceRefusesToStartWithoutRoom(t *testing.T) {
	_, err := NewConcurrency(discard, NoMetrics{}, &ConcurrencyConfig{
		Mode: ModeEnforce, MemoryLimit: MemoryLimit{Bytes: mib, Name: "Go memory limit", Remedy: "Raise GOMEMLIMIT"},
		HeapBaselineBytes: mib, HeapReserveBytes: mib, PeakBytesPerSecret: 1024, DefaultSecretWeight: 10,
	})
	require.EqualError(t, err, "SECRET_READ_CONCURRENCY_LIMIT_MODE is enforce, but the Go memory limit (1048576 bytes) leaves no room for secret list requests after SECRET_READ_HEAP_BASELINE_BYTES (1048576) and SECRET_READ_HEAP_RESERVE_BYTES (1048576). Raise GOMEMLIMIT or lower those values")
}

func TestNewConcurrency_ObserveStartsWithoutRoomAndReportsEveryRead(t *testing.T) {
	metrics := &recorder{}
	limit, err := NewConcurrency(discard, metrics, &ConcurrencyConfig{
		Mode: ModeObserve, MemoryLimit: MemoryLimit{Bytes: mib},
		HeapBaselineBytes: mib, HeapReserveBytes: mib, PeakBytesPerSecret: 1024, DefaultSecretWeight: 10,
	})
	require.NoError(t, err)
	read, err := limit.Acquire(Caller{}, nil, "")
	require.NoError(t, err)
	read.Release()
	require.Equal(t, []exceeded{{BucketReadBudget, OutcomeWouldRefuse, ""}}, metrics.exceeded)
}

func TestAcquire_Answers503AtOnceWithoutRoomAndAdmitsAgainOnceRoomFrees(t *testing.T) {
	limit, metrics := newLimit(t, ModeEnforce, 20, false)
	first, err := limit.Acquire(Caller{RootOrgID: "org-a"}, nil, "")
	require.NoError(t, err)
	second, err := limit.Acquire(Caller{RootOrgID: "org-a"}, nil, "")
	require.NoError(t, err, "several requests from one organization run together while they fit")
	require.Equal(t, 20, limit.Used())

	rec := httptest.NewRecorder()
	_, err = limit.Acquire(Caller{RootOrgID: "org-b", PlanSlug: "pro"}, rec, "")
	requireBusy(t, err)
	require.Equal(t, "1", rec.Header().Get("Retry-After"))
	require.Equal(t, []exceeded{{BucketReadBudget, OutcomeRefused, "pro"}}, metrics.exceeded)
	require.Equal(t, 20, limit.Used(), "a refused read holds nothing")

	_, err = limit.Acquire(Caller{}, nil, "")
	requireBusy(t, err) // a caller without a response is refused the same way

	first.Release()
	third, err := limit.Acquire(Caller{RootOrgID: "org-b"}, nil, "")
	require.NoError(t, err)
	second.Release()
	third.Release()
	first.Release() // releasing twice frees nothing more
	require.Zero(t, limit.Used())
}

func TestTakePeakUsed_ReportsThePeakSinceThePreviousCall(t *testing.T) {
	limit, _ := newLimit(t, ModeEnforce, 40, false)
	a, _ := limit.Acquire(Caller{}, nil, "")
	b, _ := limit.Acquire(Caller{}, nil, "")
	a.Release()
	b.Release()
	require.Equal(t, 20, limit.TakePeakUsed())
	require.Zero(t, limit.TakePeakUsed())
}

func TestReportSize_HoldsTheReportedSizeInsteadOfTheEstimate(t *testing.T) {
	limit, _ := newLimit(t, ModeEnforce, 40, false)
	read, err := limit.Acquire(Caller{}, nil, "")
	require.NoError(t, err)
	require.NoError(t, read.ReportSize(3))
	require.Equal(t, 3, limit.Used())
	require.NoError(t, read.ReportSize(0))
	require.Equal(t, 1, limit.Used(), "a read always weighs at least one secret")
	read.Release()
	require.Zero(t, limit.Used())
}

func TestReportSize_LetsARunningReadAloneGrowPastTheBudget(t *testing.T) {
	limit, _ := newLimit(t, ModeEnforce, 40, false)
	read, _ := limit.Acquire(Caller{}, nil, "")
	require.NoError(t, read.ReportSize(500))
	require.Equal(t, 500, limit.Used())
	_, err := limit.Acquire(Caller{}, nil, "")
	requireBusy(t, err) // nothing runs beside it
	read.Release()
}

func TestReportSize_RefusesAReadThatNoLongerFitsAndAdmitsItOnThatSizeLater(t *testing.T) {
	limit, _ := newLimit(t, ModeEnforce, 40, false)
	other, _ := limit.Acquire(Caller{}, nil, "")
	read, _ := limit.Acquire(Caller{}, nil, "big")
	requireBusy(t, read.ReportSize(35))
	read.Release()
	require.Equal(t, 10, limit.Used())

	// The size was remembered, so the next attempt is refused at admission.
	_, err := limit.Acquire(Caller{}, nil, "big")
	requireBusy(t, err)
	other.Release()
	again, err := limit.Acquire(Caller{}, nil, "big")
	require.NoError(t, err)
	require.Equal(t, 35, limit.Used())
	again.Release()
}

func TestReportSize_ObserveRecordsOneRefusalPerRequest(t *testing.T) {
	limit, metrics := newLimit(t, ModeObserve, 40, false)
	other, _ := limit.Acquire(Caller{}, nil, "")
	read, _ := limit.Acquire(Caller{}, nil, "")
	require.NoError(t, read.ReportSize(35))
	require.NoError(t, read.ReportSize(60))
	require.Equal(t, 70, limit.Used(), "observe counts what requests really hold, past the budget")
	require.Equal(t, []exceeded{{BucketReadBudget, OutcomeWouldRefuse, ""}}, metrics.exceeded)
	read.Release()
	other.Release()
}

func TestRelease_RecordsTheLastReportedSizeAndWhetherTheEstimateWasRemembered(t *testing.T) {
	limit, metrics := newLimit(t, ModeEnforce, 40, false)
	read, _ := limit.Acquire(Caller{}, nil, "key")
	require.NoError(t, read.ReportSize(4))
	require.NoError(t, read.ReportSize(7))
	read.Release()
	require.NoError(t, read.ReportSize(30), "a size reported after the read ended is ignored")
	require.Zero(t, limit.Used())

	read, _ = limit.Acquire(Caller{}, nil, "key")
	require.Equal(t, 7, limit.Used(), "a read seen before is admitted on the size it had last time")
	require.NoError(t, read.ReportSize(7))
	read.Release()

	unreported, _ := limit.Acquire(Caller{}, nil, "other")
	unreported.Release()

	require.Equal(t, []readSize{{7, 10, EstimateDefault}, {7, 7, EstimateLastKnown}}, metrics.sizes)
}

func TestAcquire_RunsAReadLargerThanTheBudgetOnlyWhenTheInstanceIsEmpty(t *testing.T) {
	limit, _ := newLimit(t, ModeEnforce, 40, false)
	seed, _ := limit.Acquire(Caller{}, nil, "huge")
	require.NoError(t, seed.ReportSize(100))
	seed.Release()

	small, _ := limit.Acquire(Caller{}, nil, "")
	_, err := limit.Acquire(Caller{}, nil, "huge")
	requireBusy(t, err)
	small.Release()

	huge, err := limit.Acquire(Caller{}, nil, "huge")
	require.NoError(t, err)
	_, err = limit.Acquire(Caller{}, nil, "")
	requireBusy(t, err)
	huge.Release()
}

func TestAcquire_OffCountsNothing(t *testing.T) {
	limit, err := NewConcurrency(discard, NoMetrics{}, &ConcurrencyConfig{Mode: ModeOff})
	require.NoError(t, err)
	for range 100 {
		read, err := limit.Acquire(Caller{}, nil, "")
		require.NoError(t, err)
		require.NoError(t, read.ReportSize(1_000_000))
	}
	require.Zero(t, limit.Used())
}

func TestAcquire_MultiTenantKeepsAnOrganizationToItsShare(t *testing.T) {
	limit, metrics := newLimit(t, ModeEnforce, 80, true) // share: 20
	orgA, orgB := Caller{RootOrgID: "org-a"}, Caller{RootOrgID: "org-b"}

	a1, err := limit.Acquire(orgA, nil, "")
	require.NoError(t, err)
	a2, err := limit.Acquire(orgA, nil, "")
	require.NoError(t, err, "reads from one organization run together while they fit in its share")
	_, err = limit.Acquire(orgA, nil, "")
	requireBusy(t, err)
	require.Equal(t, BucketReadBudgetOrgShare, metrics.exceeded[0].bucket)
	require.Empty(t, metrics.oversized)

	b1, err := limit.Acquire(orgB, nil, "")
	require.NoError(t, err, "another organization still gets in")

	a1.Release()
	a3, err := limit.Acquire(orgA, nil, "")
	require.NoError(t, err, "a released read frees its organization's share")
	for _, read := range []*Read{a2, a3, b1} {
		read.Release()
	}
	require.Zero(t, limit.Used())
}

func TestAcquire_MultiTenantAdmitsAReadLargerThanTheShareOnlyAlone(t *testing.T) {
	limit, metrics := newLimit(t, ModeEnforce, 80, true)
	orgA := Caller{RootOrgID: "org-a"}
	seed, _ := limit.Acquire(orgA, nil, "big")
	require.NoError(t, seed.ReportSize(50))
	seed.Release()

	small, _ := limit.Acquire(orgA, nil, "")
	_, err := limit.Acquire(orgA, nil, "big")
	requireBusy(t, err)
	require.Equal(t, []Outcome{OutcomeRefused}, metrics.oversized)
	small.Release()

	big, err := limit.Acquire(orgA, nil, "big")
	require.NoError(t, err)
	_, err = limit.Acquire(orgA, nil, "")
	requireBusy(t, err)
	big.Release()
}

func TestAcquire_MultiTenantReportsAFullInstanceUnderItsOwnBucket(t *testing.T) {
	limit, metrics := newLimit(t, ModeEnforce, 40, true) // share: 10
	var reads []*Read
	for _, org := range []string{"a", "b", "c", "d"} {
		read, err := limit.Acquire(Caller{RootOrgID: org}, nil, "")
		require.NoError(t, err)
		reads = append(reads, read)
	}
	_, err := limit.Acquire(Caller{RootOrgID: "e"}, nil, "")
	requireBusy(t, err)
	require.Equal(t, BucketReadBudget, metrics.exceeded[0].bucket)
	for _, read := range reads {
		read.Release()
	}
}

func TestAcquire_MultiTenantObserveLetsAnOrganizationPastItsShare(t *testing.T) {
	limit, metrics := newLimit(t, ModeObserve, 80, true)
	orgA := Caller{RootOrgID: "org-a"}
	for range 3 {
		_, err := limit.Acquire(orgA, nil, "")
		require.NoError(t, err)
	}
	require.Equal(t, []exceeded{{BucketReadBudgetOrgShare, OutcomeWouldRefuse, ""}}, metrics.exceeded)
	require.Equal(t, 30, limit.Used())
}

type memoryBudgetStore struct {
	now    time.Time
	totals map[string]int64
	ends   map[string]time.Time
	err    error
}

func newMemoryBudgetStore() *memoryBudgetStore {
	return &memoryBudgetStore{now: time.Now(), totals: map[string]int64{}, ends: map[string]time.Time{}}
}

func (s *memoryBudgetStore) expire(key string) {
	if !s.now.Before(s.ends[key]) {
		delete(s.totals, key)
		delete(s.ends, key)
	}
}

func (s *memoryBudgetStore) Spent(_ context.Context, key string) (int64, time.Duration, error) {
	if s.err != nil {
		return 0, 0, s.err
	}
	s.expire(key)
	return s.totals[key], s.ends[key].Sub(s.now), nil
}

func (s *memoryBudgetStore) Increment(_ context.Context, key string, by int64, window time.Duration) (int64, time.Duration, error) {
	if s.err != nil {
		return 0, 0, s.err
	}
	s.expire(key)
	if _, ok := s.ends[key]; !ok {
		s.ends[key] = s.now.Add(window)
	}
	s.totals[key] += by
	return s.totals[key], s.ends[key].Sub(s.now), nil
}

func newBudget(mode Mode, credits int64) (*OrgBudget, *memoryBudgetStore, *recorder) {
	store, metrics := newMemoryBudgetStore(), &recorder{}
	return NewOrgBudget(discard, metrics, store, OrgBudgetConfig{Mode: mode, Credits: credits, SecretsPerCredit: 100, MultiTenant: true}), store, metrics
}

func TestCost_RoundsUpPerCredit(t *testing.T) {
	require.EqualValues(t, 0, Cost(0, 100))
	require.EqualValues(t, 1, Cost(1, 100))
	require.EqualValues(t, 1, Cost(100, 100))
	require.EqualValues(t, 2, Cost(101, 100))
	require.EqualValues(t, 21, Cost(101, 5))
	require.Equal(t, 6, CountReturnedSecrets(1, 2, 3))
}

func TestOrgBudget_RefusesReadsOnceTheBudgetIsSpent(t *testing.T) {
	ctx := context.Background()
	budget, store, metrics := newBudget(ModeEnforce, 2)
	org := Caller{RootOrgID: "root", PlanSlug: "pro"}

	require.NoError(t, budget.Check(ctx, org, nil))
	budget.Charge(ctx, org, 500) // one read larger than the whole budget goes through
	budget.Charge(ctx, org, 0)   // a read that returns nothing costs nothing
	require.Equal(t, []int64{5}, metrics.usage)

	store.now = store.now.Add(20 * time.Second)
	rec := httptest.NewRecorder()
	err := budget.Check(ctx, org, rec)
	var domainErr *errutil.Error
	require.ErrorAs(t, err, &domainErr)
	require.Equal(t, http.StatusTooManyRequests, domainErr.Status)
	require.Equal(t, "Your organization read more secrets in the last minute than its limit allows. Please try again in 40 seconds", domainErr.Message)
	require.Equal(t, "40", rec.Header().Get("Retry-After"))
	require.Error(t, budget.Check(ctx, org, nil), "a caller without a response is refused too")
	require.Equal(t, exceeded{BucketOrgBudget, OutcomeRefused, "pro"}, metrics.exceeded[0])

	require.NoError(t, budget.Check(ctx, Caller{RootOrgID: "other-root"}, nil), "budgets are per root organization")
	require.NoError(t, budget.Check(ctx, Caller{}, nil), "a request without an organization is left alone")

	store.now = store.now.Add(41 * time.Second)
	require.NoError(t, budget.Check(ctx, org, nil), "a new budget opens when the window ends, counted from the first charge")
}

func TestOrgBudget_RecordsHowFarTheChargeThatSpendsTheBudgetWentPastItOncePerWindow(t *testing.T) {
	ctx := context.Background()
	budget, _, metrics := newBudget(ModeEnforce, 3)
	org := Caller{RootOrgID: "root"}
	budget.Charge(ctx, org, 200)
	require.Empty(t, metrics.budgetExceeded)
	budget.Charge(ctx, org, 100) // lands exactly on the budget
	budget.Charge(ctx, org, 300)
	require.Equal(t, []int64{0}, metrics.budgetExceeded)
	require.Equal(t, []int64{2, 3, 6}, metrics.usage)
}

func TestOrgBudget_ObserveOnlyReportsAndKeepsCharging(t *testing.T) {
	ctx := context.Background()
	budget, _, metrics := newBudget(ModeObserve, 1)
	org := Caller{RootOrgID: "root"}
	budget.Charge(ctx, org, 100)
	require.NoError(t, budget.Check(ctx, org, nil))
	budget.Charge(ctx, org, 100)
	require.Equal(t, []exceeded{{BucketOrgBudget, OutcomeWouldRefuse, ""}}, metrics.exceeded)
	require.Equal(t, []int64{1, 2}, metrics.usage)
}

func TestOrgBudget_AllowsReadsWhenTheStoreFailsOrTheBudgetDoesNotApply(t *testing.T) {
	ctx := context.Background()
	budget, store, metrics := newBudget(ModeEnforce, 1)
	org := Caller{RootOrgID: "root"}
	budget.Charge(ctx, org, 100)
	store.err = errors.New("redis down")
	require.NoError(t, budget.Check(ctx, org, nil))
	budget.Charge(ctx, org, 100)
	require.Equal(t, []int64{1}, metrics.usage)

	for _, cfg := range []OrgBudgetConfig{
		{Mode: ModeOff, Credits: 1, SecretsPerCredit: 100, MultiTenant: true},
		{Mode: ModeEnforce, Credits: 1, SecretsPerCredit: 100, MultiTenant: false},
	} {
		idle := newMemoryBudgetStore()
		unused := NewOrgBudget(discard, NoMetrics{}, idle, cfg)
		unused.Charge(ctx, org, 1000)
		require.NoError(t, unused.Check(ctx, org, nil))
		require.Empty(t, idle.totals)
	}
}

func TestImportSearch_ChecksTheBudgetFirstAndChargesTheLargestSizeLoaded(t *testing.T) {
	ctx := context.Background()
	budget, store, _ := newBudget(ModeEnforce, 2)
	limit, _ := newLimit(t, ModeEnforce, 1000, false)
	org := Caller{RootOrgID: "root"}

	search, err := StartImportSearch(ctx, budget, limit, org, nil, "imports")
	require.NoError(t, err)
	require.NoError(t, search.ReportSize(250))
	require.NoError(t, search.ReportSize(40))
	search.Finish(ctx, nil)
	require.EqualValues(t, 3, store.totals["secrets-org-budget:root"])
	require.Zero(t, limit.Used())

	_, err = StartImportSearch(ctx, budget, limit, org, nil, "imports")
	require.Error(t, err, "a spent budget starts nothing")
	require.Zero(t, limit.Used())
	require.EqualValues(t, 3, store.totals["secrets-org-budget:root"])
}

func TestImportSearch_ChargesNothingWhenTheSearchFailsOrTheSlotRefuses(t *testing.T) {
	ctx := context.Background()
	budget, store, _ := newBudget(ModeEnforce, 2)
	limit, _ := newLimit(t, ModeEnforce, 20, false)
	org := Caller{RootOrgID: "root"}

	search, err := StartImportSearch(ctx, budget, limit, org, nil, "imports")
	require.NoError(t, err)
	require.NoError(t, search.ReportSize(15))
	search.Finish(ctx, errors.New("decrypt failed"))
	require.Empty(t, store.totals)

	blocker, _ := limit.Acquire(org, nil, "")
	_, err = StartImportSearch(ctx, budget, limit, org, nil, "imports")
	requireBusy(t, err)
	require.Empty(t, store.totals)
	blocker.Release()
}

func TestParseMode(t *testing.T) {
	mode, err := ParseMode("")
	require.NoError(t, err)
	require.Equal(t, ModeOff, mode)
	mode, err = ParseMode("enforce")
	require.NoError(t, err)
	require.Equal(t, ModeEnforce, mode)
	_, err = ParseMode("on")
	require.Error(t, err)
}
