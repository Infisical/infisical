// Package billingtest holds the fakes billing's service and handler tests run on.
package billingtest

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"

	billingservice "github.com/infisical/api/internal/domain/platform/billing/service"
	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Call is one request the fake License Server received.
type Call struct {
	Method string
	Suffix string
	Body   json.RawMessage
}

// FakeLicenseServer answers billing requests from scripted responses, keyed by "METHOD suffix".
type FakeLicenseServer struct {
	mu           sync.Mutex
	answers      map[string]answer
	catalog      json.RawMessage
	calls        []Call
	Disabled     bool
	Entitlements *licenseserver.Entitlements
	RegionTag    string
}

type answer struct {
	status int
	body   string
	err    error
}

func NewFakeLicenseServer() *FakeLicenseServer {
	return &FakeLicenseServer{answers: map[string]answer{}}
}

// Answer scripts the JSON body returned for a method and suffix.
func (f *FakeLicenseServer) Answer(method, suffix string, status int, body string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.answers[method+" "+suffix] = answer{status: status, body: body}
}

// Fail scripts an error for a method and suffix.
func (f *FakeLicenseServer) Fail(method, suffix string, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.answers[method+" "+suffix] = answer{err: err}
}

func (f *FakeLicenseServer) SetCatalog(body string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.catalog = json.RawMessage(body)
}

// Calls returns the billing requests received, in order.
func (f *FakeLicenseServer) Calls() []Call {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Call(nil), f.calls...)
}

func (f *FakeLicenseServer) Billing(_ context.Context, req licenseserver.BillingRequest) (json.RawMessage, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	call := Call{Method: req.Method, Suffix: req.Suffix}
	if req.Body != nil {
		call.Body, _ = json.Marshal(req.Body)
	}
	f.calls = append(f.calls, call)
	scripted, ok := f.answers[req.Method+" "+req.Suffix]
	if !ok {
		return nil, 0, errutil.InternalServer("fake License Server: no answer scripted for %s %s", req.Method, req.Suffix)
	}
	if scripted.err != nil {
		return nil, 0, scripted.err
	}
	if scripted.status >= http.StatusMultipleChoices {
		for _, accepted := range req.AcceptStatus {
			if accepted == scripted.status {
				return json.RawMessage(scripted.body), scripted.status, nil
			}
		}
		return nil, scripted.status, errutil.BadRequest("fake License Server refused with %d", scripted.status)
	}
	return json.RawMessage(scripted.body), scripted.status, nil
}

func (f *FakeLicenseServer) Catalog(context.Context, string) (json.RawMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.catalog, nil
}

func (f *FakeLicenseServer) Subscription(ctx context.Context, _ string) (json.RawMessage, error) {
	raw, status, err := f.Billing(ctx, licenseserver.BillingRequest{Method: http.MethodGet, Suffix: "/subscription", AcceptStatus: []int{http.StatusNotFound}})
	if err != nil || status == http.StatusNotFound {
		return nil, err
	}
	return raw, nil
}

func (f *FakeLicenseServer) IsEnabled() bool { return !f.Disabled }

// GetEntitlements returns Entitlements, nil standing for an answer the License Server failed to give.
func (f *FakeLicenseServer) GetEntitlements(context.Context, licenseserver.EntitlementOrg) *licenseserver.Entitlements {
	return f.Entitlements
}
func (f *FakeLicenseServer) Region() string { return f.RegionTag }

// FakePermissions grants billing actions per org. An org with no entry has no such member.
type FakePermissions struct {
	// Actions maps an org ID to the Billing actions the actor holds there.
	Actions map[string][]billingservice.BillingAction
	// SubOrgs are refused every billing action, as orgs that are not the root.
	SubOrgs map[string]bool
}

func (p *FakePermissions) AssertMember(_ context.Context, _ *auth.Identity, orgID string) error {
	if _, member := p.Actions[orgID]; !member {
		return errutil.Forbidden("You are not a member of this organization with ID %s.", orgID)
	}
	return nil
}

func (p *FakePermissions) AssertBilling(ctx context.Context, actor *auth.Identity, orgID string, action billingservice.BillingAction) error {
	if err := p.AssertMember(ctx, actor, orgID); err != nil {
		return err
	}
	if p.SubOrgs[orgID] {
		return errutil.Forbidden("Child organization cannot do this operation")
	}
	for _, held := range p.Actions[orgID] {
		if held == action {
			return nil
		}
	}
	return errutil.Forbidden("You are not allowed to %s on billing", action).WithName("PermissionDenied")
}

// Refresh is one plan revalidation License was asked for.
type Refresh struct {
	OrgID string
	// AfterBillingChange is false for a direct refetch.
	AfterBillingChange bool
	Checkout           bool
}

// FakePlans records plan refreshes and serves one plan per org.
type FakePlans struct {
	mu         sync.Mutex
	Plans      map[string]*licensemodels.Plan
	refreshes  []Refresh
	RefreshErr error
}

func (p *FakePlans) GetPlan(_ context.Context, orgID string) *licensemodels.Plan {
	return p.Plans[orgID]
}

func (p *FakePlans) RefreshPlan(_ context.Context, orgID string) error {
	if p.RefreshErr != nil {
		return p.RefreshErr
	}
	p.record(Refresh{OrgID: orgID})
	return nil
}

func (p *FakePlans) RefreshPlanAfterBillingChange(_ context.Context, orgID string, checkout bool) {
	p.record(Refresh{OrgID: orgID, AfterBillingChange: true, Checkout: checkout})
}

func (p *FakePlans) record(refresh Refresh) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.refreshes = append(p.refreshes, refresh)
}

func (p *FakePlans) Refreshes() []Refresh {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]Refresh(nil), p.refreshes...)
}

// FakeUsage counts usage per meter key; a missing key is a dimension nothing meters.
type FakeUsage map[string]int

var _ billingservice.UsageCounter = (*FakeMetering)(nil)

// FakeMetering adds breakdowns per meter key to FakeUsage, and records the scope last asked for.
type FakeMetering struct {
	FakeUsage
	Breakdowns map[string]licensemodels.UsageBreakdown
	LastScope  licensemodels.UsageScope
}

func (m *FakeMetering) UsageBreakdown(_ context.Context, meter licensemodels.Meter, scope licensemodels.UsageScope) (licensemodels.UsageBreakdown, bool, error) {
	m.LastScope = scope
	breakdown, counted := m.Breakdowns[meter.Key]
	return breakdown, counted, nil
}

func (u FakeUsage) CountUsage(_ context.Context, _ string, meter licensemodels.Meter) (int, bool, error) {
	value, counted := u[meter.Key]
	return value, counted, nil
}

// FakeOrgs names orgs by ID; every org is a root and its slug is its lowercased name.
type FakeOrgs map[string]string

func (o FakeOrgs) org(orgID string) billingservice.Org {
	return billingservice.Org{ID: orgID, Name: o[orgID], Slug: strings.ToLower(o[orgID])}
}

func (o FakeOrgs) FindOrg(_ context.Context, orgID string) (*billingservice.Org, error) {
	if _, found := o[orgID]; !found {
		return nil, nil
	}
	org := o.org(orgID)
	return &org, nil
}

func (o FakeOrgs) ListOrgTree(_ context.Context, rootOrgID string) ([]billingservice.Org, error) {
	var orgs []billingservice.Org
	for _, orgID := range slices.Sorted(maps.Keys(o)) {
		if rootOrgID == "" || orgID == rootOrgID {
			orgs = append(orgs, o.org(orgID))
		}
	}
	return orgs, nil
}

func (o FakeOrgs) ListRootOrgs(_ context.Context, search string, limit, offset int) ([]billingservice.Org, int, error) {
	matches := []billingservice.Org{}
	for _, orgID := range slices.Sorted(maps.Keys(o)) {
		if org := o.org(orgID); strings.Contains(org.Slug, strings.ToLower(search)) {
			matches = append(matches, org)
		}
	}
	slices.SortFunc(matches, func(a, b billingservice.Org) int { return strings.Compare(a.Name, b.Name) })
	total := len(matches)
	offset = min(offset, total)
	return matches[offset:min(total, offset+limit)], total, nil
}

// FakeProjects names projects by ID.
type FakeProjects map[string]string

func (p FakeProjects) ProjectNames(_ context.Context, projectIDs []string) (map[string]string, error) {
	names := map[string]string{}
	for _, id := range projectIDs {
		if name, found := p[id]; found {
			names[id] = name
		}
	}
	return names, nil
}
