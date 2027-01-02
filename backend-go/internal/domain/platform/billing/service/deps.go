// Package service is the billing portal an org's billing admins use: the org plan reads, the
// catalog, self-serve checkout, plan upgrades, commitments, trials and the Stripe portal.
//
// Billing writes nothing of its own. Every command checks the Billing permission at the root org,
// calls the License Server, then asks License to revalidate the plan: over the longer checkout
// window when the change only applies once the customer finishes in Stripe.
package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
)

// BillingAction is an action on the org Billing permission subject.
type BillingAction string

const (
	BillingRead   BillingAction = "read"
	BillingManage BillingAction = "manage-billing"
)

// Permissions answers what an actor may do at an org. Both refuse a token scoped to another org
// and an actor with no membership, in that order.
type Permissions interface {
	// AssertMember passes for any member of the org, root or sub-org.
	AssertMember(ctx context.Context, actor *auth.Identity, orgID string) error
	// AssertBilling also refuses a sub-org, then checks the action on the Billing subject.
	AssertBilling(ctx context.Context, actor *auth.Identity, orgID string, action BillingAction) error
}

// LicenseServer is the License Server's billing API.
type LicenseServer interface {
	Billing(ctx context.Context, req licenseserver.BillingRequest) (json.RawMessage, int, error)
	Catalog(ctx context.Context, orgID string) (json.RawMessage, error)
	Subscription(ctx context.Context, orgID string) (json.RawMessage, error)
	// GetEntitlements returns nil when the License Server gave no usable answer.
	GetEntitlements(ctx context.Context, org licenseserver.EntitlementOrg) *licenseserver.Entitlements
	IsEnabled() bool
	Region() string
}

// Plans is License's plan cache.
type Plans interface {
	GetPlan(ctx context.Context, orgID string) *licensemodels.Plan
	RefreshPlan(ctx context.Context, orgID string) error
	RefreshPlanAfterBillingChange(ctx context.Context, orgID string, checkout bool)
}

// UsageCounter counts what an org uses now. counted is false when nothing meters the dimension.
type UsageCounter interface {
	CountUsage(ctx context.Context, orgID string, meter licensemodels.Meter) (value int, counted bool, err error)
	UsageBreakdown(ctx context.Context, meter licensemodels.Meter, scope licensemodels.UsageScope) (breakdown licensemodels.UsageBreakdown, counted bool, err error)
}

// Org is an organization as billing shows it and names it to the License Server. RootOrgID is
// "" for a root org.
type Org struct {
	ID        string
	Name      string
	Slug      string
	RootOrgID string
}

// Orgs reads organizations; FindOrg returns nil for an unknown org.
type Orgs interface {
	FindOrg(ctx context.Context, orgID string) (*Org, error)
	// ListOrgTree is a root org and its sub-orgs; every org on the instance when rootOrgID is "".
	ListOrgTree(ctx context.Context, rootOrgID string) ([]Org, error)
	// ListRootOrgs pages root orgs by name; search matches part of the name or slug.
	ListRootOrgs(ctx context.Context, search string, limit, offset int) (orgs []Org, totalCount int, err error)
}

// Projects names the projects that still exist among projectIDs, by ID.
type Projects interface {
	ProjectNames(ctx context.Context, projectIDs []string) (map[string]string, error)
}

// Config is the part of the instance configuration billing depends on.
type Config struct {
	IsCloud bool
	SiteURL string
}

type Deps struct {
	Permissions   Permissions
	LicenseServer LicenseServer
	Plans         Plans
	Usage         UsageCounter
	Orgs          Orgs
	Projects      Projects
	Config        Config
	// Now defaults to time.Now.
	Now func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	svc := &Service{logger: logger, deps: *deps}
	if svc.deps.Now == nil {
		svc.deps.Now = time.Now
	}
	return svc
}
