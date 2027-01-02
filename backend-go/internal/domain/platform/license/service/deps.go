package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/license/store"
)

// Policy decides what the instance and each cloud org get. It is the enterprise half of licensing.
type Policy interface {
	// RefreshInstanceEntitlements returns nil when the instance has no online license.
	RefreshInstanceEntitlements(ctx context.Context, renewToken bool) (*models.InstanceEntitlements, error)
	FetchPlan(ctx context.Context, rootOrg licenseserver.EntitlementOrg) (*models.Plan, error)
	FreePlan() *models.Plan
	IsOffline() bool
}

// PlanCache is the shared cache of cloud plans, keyed by root org.
type PlanCache interface {
	Read(ctx context.Context, rootOrgID string) (store.CachedPlan, error)
	Write(ctx context.Context, rootOrgID string, plan *models.Plan) error
	MarkForRevalidation(ctx context.Context, rootOrgID string, checkout bool) error
	Delete(ctx context.Context, rootOrgID string) error
	AcquireRevalidateLock(ctx context.Context, rootOrgID string) (bool, error)
}

// OrgDirectory is what License needs to know about organizations, which another domain owns.
type OrgDirectory interface {
	// FindRootOrgID returns "" when the org does not exist.
	FindRootOrgID(ctx context.Context, orgID string) (string, error)
	CountBillableActors(ctx context.Context, scope models.UsageScope) (users, identities int, err error)
	BillableIdentityOwnership(ctx context.Context, scope models.UsageScope) ([]models.UsageAttribution, error)
}

// OrgCloser closes a deleted org's licenses on the License Server.
type OrgCloser interface {
	DeleteOrganization(ctx context.Context, orgID string) (*licenseserver.OrgDeletedResult, error)
}

// UsageSink is the License Server as the usage reporter sees it.
type UsageSink interface {
	IsEnabled() bool
	CanReportUsage() bool
	ReportSnapshot(ctx context.Context, orgID string, snapshot licenseserver.UsageSnapshot) (licenseserver.SnapshotOutcome, error)
	ReportEvents(ctx context.Context, orgID string, events []licenseserver.MeteringEvent, source licenseserver.UsageSource) (licenseserver.EventsOutcome, error)
}

// UsageReportCache remembers what was last reported and when an org's meters were last resent.
type UsageReportCache interface {
	AcquireReconcileMarker(ctx context.Context, orgID string) (bool, error)
	IsReconciled(ctx context.Context, orgID string) (bool, error)
	LastReported(ctx context.Context, reportOrgID, meterKey string) (*int, error)
	RecordReported(ctx context.Context, reportOrgID, meterKey string, value int) error
}

// UsageCounter counts one count meter. Breakdown uses the same rules as Count, so the billed
// figure and its explanation agree.
type UsageCounter interface {
	Meter() models.Meter
	Count(ctx context.Context, scope models.UsageScope) (int, error)
	Breakdown(ctx context.Context, scope models.UsageScope) (models.UsageBreakdown, error)
}

// UsageEventJob asks the worker to recount one meter for an org. The JSON shape is frozen: pods of
// the previous release read the same jobs.
type UsageEventJob struct {
	OrgID        string `json:"orgId"`
	DimensionKey string `json:"dimensionKey"`
}

// MeteringEventsJob carries billable facts of one dimension to the worker. The JSON shape is frozen.
type MeteringEventsJob struct {
	OrgID  string                `json:"orgId"`
	Events []MeteringEventRecord `json:"events"`
}

type MeteringEventRecord struct {
	EventID      string  `json:"eventId"`
	DimensionKey string  `json:"dimensionKey"`
	Quantity     float64 `json:"quantity"`
	OccurredAt   string  `json:"occurredAt"`
}

// JobQueue enqueues the usage jobs.
type JobQueue interface {
	// EnqueueUsageEvent is debounced: a pending job for the same org and dimension absorbs this one.
	EnqueueUsageEvent(ctx context.Context, job UsageEventJob) error
	// EnqueueMeteringEvents delivers every job: no debounce.
	EnqueueMeteringEvents(ctx context.Context, job MeteringEventsJob) error
}
