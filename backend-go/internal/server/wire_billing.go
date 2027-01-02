package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	billinghandler "github.com/infisical/api/internal/domain/platform/billing/handler"
	billingservice "github.com/infisical/api/internal/domain/platform/billing/service"
	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/gocasl"
)

func init() {
	var handler *billinghandler.Handler
	RegisterDomain(Domain{
		Name: "platform/billing",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			svc := billingservice.New(ctx, w.Logger, &billingservice.Deps{
				Permissions:   billingPermissions{permission: w.Services.Platform.Permission, db: w.Infra.DB},
				LicenseServer: billingLicenseServer{w},
				Plans:         billingPlans{w},
				Usage:         billingUsage{w},
				Orgs:          billingOrgs{db: w.Infra.DB},
				Config:        billingservice.Config{IsCloud: cfg.IsCloud, SiteURL: cfg.SiteURL},
			})
			handler = billinghandler.New(svc, billingTelemetry{logger: w.Logger})
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/organizations", handler.Register) },
	})
}

// License is built by its own wire file in an undefined order, so its services are resolved
// when a request runs.
type (
	billingLicenseServer struct{ w *Wiring }
	billingPlans         struct{ w *Wiring }
	billingUsage         struct{ w *Wiring }
)

func (l billingLicenseServer) client() *licenseserver.Client {
	return Resolve[*licenseserver.Client](l.w, licenseServerName)
}

func (l billingLicenseServer) Billing(ctx context.Context, req licenseserver.BillingRequest) (json.RawMessage, int, error) {
	return l.client().Billing(ctx, req)
}

func (l billingLicenseServer) Catalog(ctx context.Context, orgID string) (json.RawMessage, error) {
	return l.client().Catalog(ctx, orgID)
}

func (l billingLicenseServer) Subscription(ctx context.Context, orgID string) (json.RawMessage, error) {
	return l.client().Subscription(ctx, orgID)
}

func (l billingLicenseServer) GetEntitlements(ctx context.Context, org licenseserver.EntitlementOrg) *licenseserver.Entitlements {
	return l.client().GetEntitlements(ctx, org)
}

func (l billingLicenseServer) IsEnabled() bool { return l.client().IsEnabled() }
func (l billingLicenseServer) Region() string  { return l.client().Region() }

func (p billingPlans) license() *licenseservice.Service {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName)
}

func (p billingPlans) GetPlan(ctx context.Context, orgID string) *licensemodels.Plan {
	return p.license().GetPlan(ctx, orgID)
}

func (p billingPlans) RefreshPlan(ctx context.Context, orgID string) error {
	return p.license().RefreshPlan(ctx, orgID)
}

func (p billingPlans) RefreshPlanAfterBillingChange(ctx context.Context, orgID string, checkout bool) {
	p.license().RefreshPlanAfterBillingChange(ctx, orgID, checkout)
}

func (u billingUsage) CountUsage(ctx context.Context, orgID string, meter licensemodels.Meter) (int, bool, error) {
	return Resolve[*licenseservice.Metering](u.w, licenseMeteringName).CountUsage(ctx, orgID, meter)
}

// billingOrgs reads organization names from their table.
// TODO(port): organizations. Replace with the organizations domain's service once it is ported.
type billingOrgs struct{ db pg.DB }

func (o billingOrgs) FindOrg(ctx context.Context, orgID string) (*billingservice.Org, error) {
	var org billingservice.Org
	err := o.db.Replica().QueryRow(ctx, `SELECT name, slug FROM organizations WHERE id = @orgId`, pgx.NamedArgs{"orgId": orgID}).Scan(&org.Name, &org.Slug)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErrf("billingOrgs.FindOrg(orgId=%s): %w", orgID, err)
	}
	return &org, nil
}

// billingPermissions is the org permission check billing needs, in the order the organizations
// domain applies it: token scope, membership, root org, then the Billing subject.
// TODO(port): organizations. Replace with the organizations domain's org permission service,
// which also enforces the org's SSO policy.
type billingPermissions struct {
	permission *permission.Service
	db         pg.DB
}

const (
	orgRoleAdmin  = "admin"
	orgRoleMember = "member"
	orgRoleCustom = "custom"

	billingSubject = "billing"
)

func (p billingPermissions) AssertMember(ctx context.Context, actor *auth.Identity, orgID string) error {
	_, err := p.grants(ctx, actor, orgID)
	return err
}

func (p billingPermissions) AssertBilling(ctx context.Context, actor *auth.Identity, orgID string, action billingservice.BillingAction) error {
	grants, err := p.grants(ctx, actor, orgID)
	if err != nil {
		return err
	}
	var isSubOrg bool
	err = p.db.Replica().QueryRow(ctx, `SELECT "rootOrgId" IS NOT NULL FROM organizations WHERE id = @orgId`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&isSubOrg)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return errutil.DatabaseErr("Failed to load organization").WithErrf("billingPermissions.AssertBilling(orgId=%s): %w", orgID, err)
	}
	if isSubOrg {
		return errutil.Forbidden("Child organization cannot do this operation")
	}
	if !canOnBilling(grants, string(action)) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, billingSubject).WithName("PermissionDenied")
	}
	return nil
}

func (p billingPermissions) grants(ctx context.Context, actor *auth.Identity, orgID string) ([]permission.OrgGrant, error) {
	if orgID != actor.OrgID.String() {
		return nil, errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	grants, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, uuid.UUID(actor.OrgID))
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", orgID, actor.Actor)
	}
	return grants, nil
}

// canOnBilling evaluates the Billing subject over everything the actor holds. Built-in admin
// reads and manages billing, member reads it, no-access holds nothing; a custom role or privilege
// carries packed CASL rules, where the last matching rule decides, as CASL does.
func canOnBilling(grants []permission.OrgGrant, action string) bool {
	allowed := false
	for _, grant := range grants {
		switch {
		case grant.Role == orgRoleAdmin:
			allowed = true
		case grant.Role == orgRoleMember:
			allowed = allowed || action == string(billingservice.BillingRead)
		case grant.Role == orgRoleCustom || grant.Permissions != nil:
			if grant.Permissions == nil {
				continue
			}
			var packed []gocasl.PackedRule
			if err := json.Unmarshal([]byte(*grant.Permissions), &packed); err != nil {
				continue
			}
			for _, rule := range gocasl.UnpackRules(packed) {
				if ruleCovers(rule.Subject, billingSubject, "all") && ruleCovers(rule.Action, action, "manage") {
					allowed = !rule.Inverted
				}
			}
		}
	}
	return allowed
}

func ruleCovers(values []string, want, wildcard string) bool {
	for _, value := range values {
		if value == want || value == wildcard {
			return true
		}
	}
	return false
}

// billingTelemetry logs accepted billing commands.
// TODO(port): license-telemetry. Send these through the PostHog recorder once it is ported.
type billingTelemetry struct{ logger *slog.Logger }

func (t billingTelemetry) Record(ctx context.Context, event, organizationID string, properties map[string]any) {
	t.logger.InfoContext(ctx, "product analytics event not sent: PostHog recorder not ported",
		slog.String("event", event), slog.String("organizationId", organizationID), slog.Any("properties", properties))
}
