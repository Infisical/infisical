package secretread

import (
	"context"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	budgetWindow    = time.Minute
	budgetKeyPrefix = "secrets-org-budget:"
)

// BudgetStore keeps each organization's spent credits for the current window.
type BudgetStore interface {
	// Spent returns the credits spent under key (0 when there are none) and the
	// time left in its window. It must read the primary, which every charge
	// writes to, so replica lag cannot hide credits already spent.
	Spent(ctx context.Context, key string) (credits int64, ttl time.Duration, err error)
	// Increment adds by to key, starting a window on the first charge, and returns the new total.
	Increment(ctx context.Context, key string, by int64, window time.Duration) (total int64, ttl time.Duration, err error)
}

// OrgBudgetConfig holds the SECRET_READ_ORG_BUDGET* settings.
type OrgBudgetConfig struct {
	Mode Mode
	// Credits a root organization may spend per minute.
	Credits int64
	// SecretsPerCredit secrets cost one credit, rounded up.
	SecretsPerCredit int
	// MultiTenant is true where the rate limiter runs; elsewhere there is no budget.
	MultiTenant bool
}

// OrgBudget is the per-root-organization budget of secrets read per minute. The
// check runs before a read and the charge after it, because the cost is unknown
// until the secrets are loaded: one read may overshoot the budget, and it is the
// next one that is refused. A store failure allows the read.
type OrgBudget struct {
	cfg      OrgBudgetConfig
	logger   *slog.Logger
	metrics  Metrics
	store    BudgetStore
	failures logThrottle
}

func NewOrgBudget(logger *slog.Logger, metrics Metrics, store BudgetStore, cfg OrgBudgetConfig) *OrgBudget {
	return &OrgBudget{cfg: cfg, logger: logger, metrics: metrics, store: store}
}

func (b *OrgBudget) applies(caller Caller) bool {
	return b.cfg.Mode != ModeOff && b.cfg.MultiTenant && caller.RootOrgID != ""
}

func (b *OrgBudget) logFailure(ctx context.Context, err error, step, orgID string) {
	if b.failures.allow("failure") {
		b.logger.WarnContext(ctx, "secretsOrgBudget: failed to "+step+" the secret read budget", slog.String("orgId", orgID), slog.Any("error", err))
	}
}

// Cost is the credits a read of secretCount secrets costs.
func Cost(secretCount, secretsPerCredit int) int64 {
	return int64(math.Ceil(float64(secretCount) / float64(secretsPerCredit)))
}

// Check refuses the read with a 429 when the organization already spent its
// budget (enforce), setting Retry-After on w when w is not nil.
func (b *OrgBudget) Check(ctx context.Context, caller Caller, w http.ResponseWriter) error {
	if !b.applies(caller) {
		return nil
	}
	spent, ttl, err := b.store.Spent(ctx, budgetKeyPrefix+caller.RootOrgID)
	if err != nil {
		b.logFailure(ctx, err, "read", caller.RootOrgID)
		return nil
	}
	if spent < b.cfg.Credits {
		return nil
	}
	if b.cfg.Mode != ModeEnforce {
		b.metrics.LimitExceeded(BucketOrgBudget, OutcomeWouldRefuse, caller.PlanSlug)
		return nil
	}
	b.metrics.LimitExceeded(BucketOrgBudget, OutcomeRefused, caller.PlanSlug)
	retryAfter := max(1, int(math.Ceil(ttl.Seconds())))
	if w != nil {
		w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
	}
	return errutil.RateLimit("Your organization read more secrets in the last minute than its limit allows. Please try again in %d seconds", retryAfter)
}

// Charge spends the cost of a finished read of secretCount secrets. It never
// fails the request, and still charges when the client has gone away.
func (b *OrgBudget) Charge(ctx context.Context, caller Caller, secretCount int) {
	if !b.applies(caller) {
		return
	}
	cost := Cost(secretCount, b.cfg.SecretsPerCredit)
	if cost <= 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	total, _, err := b.store.Increment(ctx, budgetKeyPrefix+caller.RootOrgID, cost, budgetWindow)
	if err != nil {
		b.logFailure(ctx, err, "charge", caller.RootOrgID)
		return
	}
	b.metrics.OrgBudgetUsage(total, caller.PlanSlug)

	exceeded := total - b.cfg.Credits
	if spentLastOfBudget := exceeded >= 0 && exceeded < cost; !spentLastOfBudget {
		return
	}
	b.metrics.OrgBudgetExceeded(exceeded, caller.PlanSlug)
	b.logger.InfoContext(ctx, "secretsOrgBudget: organization spent its secret read budget",
		slog.String("orgId", caller.RootOrgID), slog.Int64("cost", cost), slog.Int64("used", total),
		slog.Int64("budget", b.cfg.Credits), slog.Int64("exceeded", exceeded))
}

// CountReturnedSecrets is what a list route charges: its own secrets plus those of every import.
func CountReturnedSecrets(secretCount int, importedSecretCounts ...int) int {
	for _, imported := range importedSecretCounts {
		secretCount += imported
	}
	return secretCount
}

// ImportSearch is the budget and slot of a read of one secret by name that has
// to load every imported secret to look for it. A secret found in its own folder
// never starts one, so it is never checked or charged.
type ImportSearch struct {
	budget *OrgBudget
	caller Caller
	read   *Read
	loaded int
}

// StartImportSearch checks the budget, then takes the slot.
func StartImportSearch(ctx context.Context, budget *OrgBudget, limit *Concurrency, caller Caller, w http.ResponseWriter, sizeKey string) (*ImportSearch, error) {
	if err := budget.Check(ctx, caller, w); err != nil {
		return nil, err
	}
	read, err := limit.Acquire(caller, w, sizeKey)
	if err != nil {
		return nil, err
	}
	return &ImportSearch{budget: budget, caller: caller, read: read}, nil
}

func (s *ImportSearch) ReportSize(secretCount int) error {
	s.loaded = max(s.loaded, secretCount)
	return s.read.ReportSize(secretCount)
}

// Finish releases the slot. Only a search that completed (searchErr nil) is
// charged, for the imported secrets it loaded rather than the one it returns.
func (s *ImportSearch) Finish(ctx context.Context, searchErr error) {
	s.read.Release()
	if searchErr == nil {
		s.budget.Charge(ctx, s.caller, s.loaded)
	}
}
