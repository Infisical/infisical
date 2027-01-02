package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	ssoservice "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/service"
	ssostore "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/store"
	samlhandler "github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/handler"
	samlservice "github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/service"
	samlstore "github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// SamlConfig is the name other domains Resolve for an org's SAML sign-in config (*samlservice.Service).
const SamlConfig = "platform/userfederation/samlconfig"

func init() {
	var handler *samlhandler.Handler
	RegisterDomain(Domain{
		Name: SamlConfig,
		Build: func(ctx context.Context, w *Wiring) error {
			svc := samlservice.New(ctx, w.Logger, &samlservice.Deps{
				Store:         samlstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Runner:        pgtx.NewRunner(w.Infra.DB, samlstore.NewPostgres),
				Permission:    ssoConfigPermission{w.Services.Platform.Permission},
				License:       ssoConfigLicense{w},
				Organizations: ssoConfigOrganizations{w.Infra.DB},
				Methods:       activeSsoMethods{w.Infra.DB},
				Enforcement:   lazySsoEnforcement{w},
				Cipher:        githubOrgSyncCipher{w},
				SiteURL:       w.Infra.Config.SiteURL,
			})
			Provide(w, SamlConfig, svc)
			handler = samlhandler.New(svc, w.Services.Platform.AuditLog, githubOrgSyncTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/sso/saml", handler.Register)
			w.Router.Route("/api/v1/sso", func(r *route.Router) {
				handler.RegisterLegacy(r)
				ssoSignInHandler.RegisterSSO(r)
			})
		},
	})
}

type ssoConfigPermission struct{ permission *permission.Service }

func (p ssoConfigPermission) AssertSso(ctx context.Context, actor *auth.Identity, action samlservice.Action) error {
	return ssoOrgPermission(p).AssertRootOrg(ctx, actor, actor.OrgID, ssoservice.Access(string(action)+" sso"))
}

// The adapters below resolve per call: domain build order is undefined.
type ssoConfigLicense struct{ w *Wiring }

func (l ssoConfigLicense) GetPlan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID.String())
}

type lazySsoEnforcement struct{ w *Wiring }

func (e lazySsoEnforcement) DisableEnforcement(ctx context.Context, tx *pgtx.Tx, orgID uuid.UUID) (bool, error) {
	return Resolve[*ssoservice.Service](e.w, OrgSsoSettings).DisableEnforcement(ctx, tx, orgID)
}

// ssoConfigOrganizations reads the org name and verified email domains from their tables.
// TODO(port): organizations — ask the organization and email domain services once they are ported.
type ssoConfigOrganizations struct{ db pg.DB }

func (o ssoConfigOrganizations) FindOrg(ctx context.Context, orgID uuid.UUID) (*samlservice.Org, error) {
	settings, err := ssostore.NewPostgres(pgtx.PoolConn(o.db)).FindByOrgID(ctx, orgID, pgtx.Primary)
	if err != nil || settings == nil {
		return nil, err
	}
	org := &samlservice.Org{Settings: settings}
	err = o.db.Primary().QueryRow(ctx, `SELECT name FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": orgID}).Scan(&org.Name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization").WithErr(err)
	}
	return org, nil
}

func (o ssoConfigOrganizations) HasVerifiedEmailDomain(ctx context.Context, orgID uuid.UUID) (bool, error) {
	var verified bool
	err := o.db.Primary().QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM email_domains WHERE "orgId" = @orgId AND status = 'verified')`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&verified)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load verified email domains").WithErr(err)
	}
	return verified, nil
}
