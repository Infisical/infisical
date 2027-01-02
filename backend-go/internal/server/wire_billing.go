package server

import (
	"context"
	"encoding/json"
	"errors"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"strings"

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
				Projects:      billingProjects{db: w.Infra.DB},
				Config:        billingservice.Config{IsCloud: cfg.IsCloud, SiteURL: cfg.SiteURL},
			})
			handler = billinghandler.New(svc, billingTelemetry{w})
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

func (u billingUsage) UsageBreakdown(ctx context.Context, meter licensemodels.Meter, scope licensemodels.UsageScope) (licensemodels.UsageBreakdown, bool, error) {
	return Resolve[*licenseservice.Metering](u.w, licenseMeteringName).UsageBreakdown(ctx, meter, scope)
}

// billingOrgs reads organization names from their table.
// TODO(port): organizations. Replace with the organizations domain's service once it is ported.
type billingOrgs struct{ db pg.DB }

const billingOrgColumns = `id::text, name, slug, COALESCE("rootOrgId"::text, '')`

func scanBillingOrgs(rows pgx.Rows) ([]billingservice.Org, error) {
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (billingservice.Org, error) {
		var org billingservice.Org
		err := row.Scan(&org.ID, &org.Name, &org.Slug, &org.RootOrgID)
		return org, err
	})
}

func (o billingOrgs) FindOrg(ctx context.Context, orgID string) (*billingservice.Org, error) {
	rows, err := o.db.Replica().Query(ctx, `SELECT `+billingOrgColumns+` FROM organizations WHERE id::text = @orgId`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErrf("billingOrgs.FindOrg(orgId=%s): %w", orgID, err)
	}
	orgs, err := scanBillingOrgs(rows)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErrf("billingOrgs.FindOrg(orgId=%s): %w", orgID, err)
	}
	if len(orgs) == 0 {
		return nil, nil
	}
	return &orgs[0], nil
}

func (o billingOrgs) ListOrgTree(ctx context.Context, rootOrgID string) ([]billingservice.Org, error) {
	rows, err := o.db.Replica().Query(ctx, `
		SELECT `+billingOrgColumns+` FROM organizations
		WHERE @rootOrgId = '' OR id::text = @rootOrgId OR "rootOrgId"::text = @rootOrgId`, pgx.NamedArgs{"rootOrgId": rootOrgID})
	if err != nil {
		return nil, errutil.DatabaseErr("List org tree names").WithErrf("billingOrgs.ListOrgTree(rootOrgId=%s): %w", rootOrgID, err)
	}
	orgs, err := scanBillingOrgs(rows)
	if err != nil {
		return nil, errutil.DatabaseErr("List org tree names").WithErrf("billingOrgs.ListOrgTree(rootOrgId=%s): %w", rootOrgID, err)
	}
	return orgs, nil
}

func (o billingOrgs) ListRootOrgs(ctx context.Context, search string, limit, offset int) ([]billingservice.Org, int, error) {
	// LIKE wildcards in the search are matched literally.
	term := "%" + strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(search) + "%"
	const matching = `FROM organizations WHERE "rootOrgId" IS NULL AND (@search = '' OR name ILIKE @term OR slug ILIKE @term)`
	args := pgx.NamedArgs{"search": search, "term": term, "limit": limit, "offset": offset}

	var totalCount int
	if err := o.db.Replica().QueryRow(ctx, `SELECT count(*) `+matching, args).Scan(&totalCount); err != nil {
		return nil, 0, errutil.DatabaseErr("List root organizations").WithErrf("billingOrgs.ListRootOrgs count: %w", err)
	}
	rows, err := o.db.Replica().Query(ctx, `SELECT `+billingOrgColumns+` `+matching+` ORDER BY name ASC LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, 0, errutil.DatabaseErr("List root organizations").WithErrf("billingOrgs.ListRootOrgs: %w", err)
	}
	orgs, err := scanBillingOrgs(rows)
	if err != nil {
		return nil, 0, errutil.DatabaseErr("List root organizations").WithErrf("billingOrgs.ListRootOrgs: %w", err)
	}
	return orgs, totalCount, nil
}

// billingProjects reads project names from their table.
// TODO(port): projects. Replace with the projects domain's service once it is ported.
type billingProjects struct{ db pg.DB }

func (p billingProjects) ProjectNames(ctx context.Context, projectIDs []string) (map[string]string, error) {
	rows, err := p.db.Replica().Query(ctx,
		`SELECT id::text, name FROM projects WHERE id::text = ANY(@projectIds) AND "deleteAfter" IS NULL`,
		pgx.NamedArgs{"projectIds": projectIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Find project names").WithErrf("billingProjects.ProjectNames: %w", err)
	}
	names := map[string]string{}
	var id, name string
	if _, err := pgx.ForEachRow(rows, []any{&id, &name}, func() error { names[id] = name; return nil }); err != nil {
		return nil, errutil.DatabaseErr("Find project names").WithErrf("billingProjects.ProjectNames: %w", err)
	}
	return names, nil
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

// billingTelemetry records accepted billing commands under the actor who made them.
type billingTelemetry struct{ w *Wiring }

func (t billingTelemetry) Record(ctx context.Context, event, organizationID string, properties map[string]any) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.Event(event), DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: organizationID, OrganizationName: actor.OrgName, Properties: properties,
	})
}
