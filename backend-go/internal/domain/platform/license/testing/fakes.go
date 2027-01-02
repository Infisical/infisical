// Package licensetest holds in-memory stand-ins for what the License domain depends on. License
// owns no tables, so there is no FakeStore: its caches run on keystore.NewMemoryKeyStore.
package licensetest

import (
	"context"
	"errors"
	"sync"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/license/service"
)

// Plan builds a plan from features, for tests. These are test data, not product defaults.
func Plan(features map[string]any) *models.Plan {
	plan, err := models.RestorePlan(features)
	if err != nil {
		panic(err)
	}
	return plan
}

// Instance builds the instance's license for tests.
func Instance(instanceType models.InstanceType, features map[string]any) *models.InstanceEntitlements {
	instance, err := models.RestoreInstanceEntitlements(instanceType, features, "")
	if err != nil {
		panic(err)
	}
	return instance
}

// FakePolicy answers plan fetches from Plans, keyed by root org. FetchErr fails every fetch.
type FakePolicy struct {
	mu       sync.Mutex
	Plans    map[string]*models.Plan
	FetchErr error
	Fetches  []string
	// Refreshed is what RefreshInstanceEntitlements returns; RefreshErr fails it.
	Refreshed  *models.InstanceEntitlements
	RefreshErr error
	Renewals   int
	Offline    bool
}

func (p *FakePolicy) RefreshInstanceEntitlements(_ context.Context, renewToken bool) (*models.InstanceEntitlements, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if renewToken {
		p.Renewals++
	}
	return p.Refreshed, p.RefreshErr
}

func (p *FakePolicy) FetchPlan(_ context.Context, rootOrg licenseserver.EntitlementOrg) (*models.Plan, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.Fetches = append(p.Fetches, rootOrg.ID)
	if p.FetchErr != nil {
		return nil, p.FetchErr
	}
	if plan, ok := p.Plans[rootOrg.ID]; ok {
		return plan, nil
	}
	return p.FreePlan(), nil
}

func (p *FakePolicy) FetchCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.Fetches)
}

func (p *FakePolicy) SetPlan(rootOrgID string, plan *models.Plan) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.Plans == nil {
		p.Plans = map[string]*models.Plan{}
	}
	p.Plans[rootOrgID] = plan
}

func (p *FakePolicy) FreePlan() *models.Plan { return Plan(map[string]any{"slug": nil}) }
func (p *FakePolicy) IsOffline() bool        { return p.Offline }

// FakeOrgDirectory knows orgs by id; Roots maps a sub-org to its root.
type FakeOrgDirectory struct {
	Roots      map[string]string
	Users      int
	Identities int
	Err        error
	Scopes     []models.UsageScope
}

func (d *FakeOrgDirectory) FindRootOrgID(_ context.Context, orgID string) (string, error) {
	return d.Roots[orgID], d.Err
}

func (d *FakeOrgDirectory) CountBillableActors(_ context.Context, scope models.UsageScope) (users, identities int, err error) {
	d.Scopes = append(d.Scopes, scope)
	return d.Users, d.Identities, d.Err
}

func (d *FakeOrgDirectory) BillableIdentityOwnership(context.Context, models.UsageScope) ([]models.UsageAttribution, error) {
	return []models.UsageAttribution{}, d.Err
}

// FakeLicenseServer records usage reports and org closures.
type FakeLicenseServer struct {
	mu              sync.Mutex
	Disabled        bool
	UsageDisabled   bool
	SnapshotOutcome licenseserver.SnapshotOutcome
	EventsOutcome   licenseserver.EventsOutcome
	Err             error
	Snapshots       []ReportedSnapshot
	Events          []ReportedEvents
	ClosedOrgs      []string
}

type ReportedSnapshot struct {
	OrgID    string
	Snapshot licenseserver.UsageSnapshot
}

type ReportedEvents struct {
	OrgID  string
	Events []licenseserver.MeteringEvent
	Source licenseserver.UsageSource
}

func (s *FakeLicenseServer) IsEnabled() bool      { return !s.Disabled }
func (s *FakeLicenseServer) CanReportUsage() bool { return !s.Disabled && !s.UsageDisabled }

func (s *FakeLicenseServer) ReportSnapshot(_ context.Context, orgID string, snapshot licenseserver.UsageSnapshot) (licenseserver.SnapshotOutcome, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Err != nil {
		return "", s.Err
	}
	s.Snapshots = append(s.Snapshots, ReportedSnapshot{OrgID: orgID, Snapshot: snapshot})
	if s.SnapshotOutcome == "" {
		return licenseserver.SnapshotReported, nil
	}
	return s.SnapshotOutcome, nil
}

func (s *FakeLicenseServer) ReportEvents(_ context.Context, orgID string, events []licenseserver.MeteringEvent, source licenseserver.UsageSource) (licenseserver.EventsOutcome, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Err != nil {
		return licenseserver.EventsOutcome{}, s.Err
	}
	s.Events = append(s.Events, ReportedEvents{OrgID: orgID, Events: events, Source: source})
	return s.EventsOutcome, nil
}

func (s *FakeLicenseServer) DeleteOrganization(_ context.Context, orgID string) (*licenseserver.OrgDeletedResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.Err != nil {
		return nil, s.Err
	}
	s.ClosedOrgs = append(s.ClosedOrgs, orgID)
	return &licenseserver.OrgDeletedResult{LicensesClosed: 1, CanceledSubscriptionIDs: []string{}}, nil
}

// FakeJobQueue records what was enqueued. Err fails every enqueue.
type FakeJobQueue struct {
	mu          sync.Mutex
	Err         error
	UsageEvents []service.UsageEventJob
	Metering    []service.MeteringEventsJob
}

func (q *FakeJobQueue) EnqueueUsageEvent(_ context.Context, job service.UsageEventJob) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.Err != nil {
		return q.Err
	}
	q.UsageEvents = append(q.UsageEvents, job)
	return nil
}

func (q *FakeJobQueue) EnqueueMeteringEvents(_ context.Context, job service.MeteringEventsJob) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.Err != nil {
		return q.Err
	}
	q.Metering = append(q.Metering, job)
	return nil
}

func (q *FakeJobQueue) UsageEventJobs() []service.UsageEventJob {
	q.mu.Lock()
	defer q.mu.Unlock()
	return append([]service.UsageEventJob(nil), q.UsageEvents...)
}

// FixedCounter counts a meter as a fixed value.
type FixedCounter struct {
	Of    models.Meter
	Value int
	Err   error
	// Scopes records what was counted.
	Scopes []models.UsageScope
}

func (c *FixedCounter) Meter() models.Meter { return c.Of }

func (c *FixedCounter) Count(_ context.Context, scope models.UsageScope) (int, error) {
	c.Scopes = append(c.Scopes, scope)
	return c.Value, c.Err
}

func (c *FixedCounter) Breakdown(context.Context, models.UsageScope) (models.UsageBreakdown, error) {
	return models.UsageBreakdown{Total: c.Value, Users: 0, Rows: []models.UsageAttribution{}}, c.Err
}

// ErrUnavailable is a ready-made failure for the fakes.
var ErrUnavailable = errors.New("licensetest: unavailable")
