package server

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	ssohandler "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/handler"
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	ssoservice "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/service"
	ssostore "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OrgSsoSettings is the name other domains Resolve to read an org's SSO settings or turn its
// enforcement off (*ssoservice.Service).
const OrgSsoSettings = "platform/userfederation/orgssosettings"

func init() {
	var handler *ssohandler.Handler
	RegisterDomain(Domain{
		Name: OrgSsoSettings,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := ssoservice.New(ctx, w.Logger, &ssoservice.Deps{
				Store: ssostore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Runner: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) ssoservice.Stores {
					return ssoservice.Stores{Settings: ssostore.NewPostgres(conn)}
				}),
				Permission: ssoOrgPermission{w.Services.Platform.Permission},
				License:    ssoPlan{w},
				Methods:    activeSsoMethods{w.Infra.DB},
				SMTP:       lazySMTPHealth{w},
				IsCloud:    w.Infra.Config.IsCloud,
			})
			Provide(w, OrgSsoSettings, svc)
			handler = ssohandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/organization", handler.Register)
		},
	})
}

// ssoOrgPermission ports orgPermissionService.getOrgPermission with the ParentOrganization scope
// for the sso and scim subjects.
// TODO(port): organizations — replace with the org permission service once it is on the base branch.
type ssoOrgPermission struct{ permission *permission.Service }

func (p ssoOrgPermission) AssertRootOrg(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, access ssoservice.Access) error {
	action, subject, _ := strings.Cut(string(access), " ")
	denied := func(format string, args ...any) error {
		return errutil.Forbidden(format, args...).WithName("PermissionDenied")
	}
	if orgID != actor.OrgID {
		return errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	grants, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, orgID)
	if err != nil {
		return err
	}
	if !member {
		return denied("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", orgID, actor.Actor)
	}
	if actor.RootOrgID != uuid.Nil && actor.RootOrgID != actor.OrgID {
		return denied("Child organization cannot do this operation")
	}
	if !orgGrantsAllow(grants, action, subject) {
		return denied("You are not allowed to %s on %s", action, subject)
	}
	return nil
}

// orgGrantsAllow applies the CASL rule order (the last matching rule decides) for a subject the
// built-in member and no-access roles hold nothing on.
func orgGrantsAllow(grants []permission.OrgGrant, action, subject string) bool {
	allowed := false
	for _, grant := range grants {
		if grant.Role == "admin" {
			allowed = true
			continue
		}
		if grant.Role != "custom" || grant.Permissions == nil {
			continue
		}
		var packed []gocasl.PackedRule
		if err := json.Unmarshal([]byte(*grant.Permissions), &packed); err != nil {
			continue
		}
		for _, rule := range gocasl.UnpackRules(packed) {
			matchesAction := slices.Contains([]string(rule.Action), action) || slices.Contains([]string(rule.Action), "manage")
			matchesSubject := slices.Contains([]string(rule.Subject), subject) || slices.Contains([]string(rule.Subject), "all")
			if matchesAction && matchesSubject {
				allowed = !rule.Inverted
			}
		}
	}
	return allowed
}

type ssoPlan struct{ w *Wiring }

func (l ssoPlan) GetPlan(ctx context.Context, orgID uuid.UUID) (*ssoservice.Plan, error) {
	plan := Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID.String())
	return &ssoservice.Plan{
		SamlSSO: plan.Has(licensemodels.FeatureSamlSso), OidcSSO: plan.Has(licensemodels.FeatureOidcSso), LDAP: plan.Has(licensemodels.FeatureLdap),
		EnforceGoogleSSO: plan.Has(licensemodels.FeatureEnforceGoogleSso), EnforceMFA: plan.Has(licensemodels.FeatureEnforceMfa),
		SCIM: plan.Has(licensemodels.FeatureScim),
	}, nil
}

// activeSsoMethods ports SsoMethodDirectory.listActiveMethods by reading the config tables.
// TODO(port): user-federation — ask the SAML, OIDC and LDAP config services once they are ported.
type activeSsoMethods struct{ db pg.DB }

func (d activeSsoMethods) ListActiveMethods(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) ([]ssomodels.ActiveMethod, error) {
	rows, err := pgtx.PoolConn(d.db).Reader(from).Query(ctx, `
		SELECT 'saml' AS method, "lastUsed" FROM saml_configs WHERE "orgId" = @orgId AND "isActive"
		UNION ALL
		SELECT 'oidc', "lastUsed" FROM oidc_configs WHERE "orgId" = @orgId AND "isActive"
		UNION ALL
		SELECT 'ldap', "lastUsed" FROM ldap_configs WHERE "orgId" = @orgId AND "isActive"`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list active SSO methods").WithErr(err)
	}
	methods, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ssomodels.ActiveMethod, error) {
		var method string
		var lastUsed *time.Time
		err := row.Scan(&method, &lastUsed)
		return ssomodels.ActiveMethod{Method: ssomodels.Provider(method), LastUsed: lastUsed}, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list active SSO methods").WithErr(err)
	}
	return methods, nil
}

// lazySMTPHealth resolves the mailer per call: domain build order is undefined.
type lazySMTPHealth struct{ w *Wiring }

func (s lazySMTPHealth) Verify(ctx context.Context) bool {
	return Resolve[mail.Mailer](s.w, Mailer).Verify(ctx)
}
