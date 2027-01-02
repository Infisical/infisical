package server

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/handler"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/store"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const secretRequestServiceName = "secretsmanager/secretrequest"

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{
		Name: secretRequestServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			a := secretRequestDependencies{w: w}
			svc := service.New(ctx, w.Logger, &service.Deps{
				Store: store.NewPostgres(pgtx.PoolConn(w.Infra.DB)), OrgAccess: a, RootKey: lazyRootKeyCipher{w},
				Users: a, Branding: a, Mailer: a, SiteURL: w.Infra.Config.SiteURL,
			})
			Provide(w, secretRequestServiceName, svc)
			h = handler.New(svc, w.Services.Platform.AuditLog, a, func(ctx context.Context, r *http.Request) (*auth.Identity, error) {
				return w.Services.Platform.ApiAuthenticator.Authenticate(ctx, r)
			})
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/shared-secrets/requests", h.Register) },
	})
}

type secretRequestDependencies struct{ w *Wiring }

func (a secretRequestDependencies) AssertMember(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) error {
	_, err := Resolve[*orgpermission.Service](a.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, orgID, orgpermission.ScopeAny)
	return err
}

func (a secretRequestDependencies) SendMail(ctx context.Context, message mail.Message) (mail.Result, error) {
	return Resolve[mail.Mailer](a.w, Mailer).SendMail(ctx, message)
}

// TODO(port): users. Read the username through the users service once it is provided.
func (a secretRequestDependencies) Username(ctx context.Context, userID uuid.UUID) (string, bool, error) {
	var username string
	err := a.w.Infra.DB.Replica().QueryRow(ctx, `SELECT username FROM users WHERE id = @id`, pgx.NamedArgs{"id": userID}).Scan(&username)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to find user").WithErrf("secretrequest.Username(id=%s): %w", userID, err)
	}
	return username, true, nil
}

// brandingRootOrg resolves the root organization that owns the branding, or reports that the plan has
// none. TODO(port): secret-approvals-sharing owns branding; use its service once it is provided.
func (a secretRequestDependencies) brandingRootOrg(ctx context.Context, orgID uuid.UUID) (uuid.UUID, *brandConfig, bool, error) {
	plan := Resolve[*licenses.Service](a.w, licenseServiceName).GetPlan(ctx, orgID.String())
	if !plan.Has(license.FeatureSecretShareExternalBranding) {
		return uuid.Nil, nil, false, nil
	}
	var root uuid.UUID
	var config brandConfig
	err := a.w.Infra.DB.Replica().QueryRow(ctx, `
		SELECT id, "secretShareBrandConfig" IS NOT NULL, "secretShareBrandConfig"->>'primaryColor', "secretShareBrandConfig"->>'secondaryColor'
		FROM organizations WHERE id = (SELECT COALESCE("rootOrgId", id) FROM organizations WHERE id = @id)`,
		pgx.NamedArgs{"id": orgID}).Scan(&root, &config.set, &config.primary, &config.secondary)
	if errors.Is(err, pgx.ErrNoRows) {
		return orgID, nil, true, nil
	}
	if err != nil {
		return uuid.Nil, nil, false, errutil.DatabaseErr("Failed to find organization").WithErrf("secretrequest.brandingRootOrg(id=%s): %w", orgID, err)
	}
	return root, &config, true, nil
}

type brandConfig struct {
	set                bool
	primary, secondary *string
}

func (a secretRequestDependencies) Branding(ctx context.Context, orgID uuid.UUID) (*models.Branding, error) {
	root, config, enabled, err := a.brandingRootOrg(ctx, orgID)
	if err != nil || !enabled {
		return nil, err
	}
	rows, err := a.w.Infra.DB.Replica().Query(ctx, `
		SELECT DISTINCT "assetType" FROM organization_assets WHERE "orgId" = @orgId AND "assetType" = ANY(@types)`,
		pgx.NamedArgs{"orgId": root, "types": []string{string(models.AssetBrandLogo), string(models.AssetBrandFavicon)}})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization assets").WithErrf("secretrequest.Branding(org=%s): %w", root, err)
	}
	types, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization assets").WithErrf("secretrequest.Branding(org=%s): %w", root, err)
	}
	branding := &models.Branding{}
	for _, t := range types {
		switch models.AssetType(t) {
		case models.AssetBrandLogo:
			branding.HasLogo = true
		case models.AssetBrandFavicon:
			branding.HasFavicon = true
		}
	}
	hasConfig := config != nil && config.set
	if !hasConfig && !branding.HasLogo && !branding.HasFavicon {
		return nil, nil //nolint:nilnil // nothing configured
	}
	if hasConfig {
		branding.PrimaryColor, branding.SecondaryColor = config.primary, config.secondary
	}
	return branding, nil
}

func (a secretRequestDependencies) BrandAsset(ctx context.Context, orgID uuid.UUID, assetType models.AssetType) (*models.Asset, error) {
	root, _, enabled, err := a.brandingRootOrg(ctx, orgID)
	if err != nil || !enabled {
		return nil, err
	}
	var asset models.Asset
	err = a.w.Infra.DB.Replica().QueryRow(ctx, `
		SELECT "contentType", data FROM organization_assets WHERE "orgId" = @orgId AND "assetType" = @type LIMIT 1`,
		pgx.NamedArgs{"orgId": root, "type": string(assetType)}).Scan(&asset.ContentType, &asset.Data)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // no asset
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find organization asset").WithErrf("secretrequest.BrandAsset(org=%s): %w", root, err)
	}
	return &asset, nil
}

// secretRequestAnalyticsProperties is the TS req.auditLogInfo the router spreads into PostHog properties.
func secretRequestAnalyticsProperties(ctx context.Context, actor *auth.Identity) map[string]any {
	properties := map[string]any{"organizationId": actor.OrgID.String()}
	if info := auth.HTTPInfoFromContext(ctx); info != nil {
		properties["ipAddress"] = info.IPAddress
		properties["userAgent"] = info.UserAgent
		properties["userAgentType"] = info.UserAgentType
	}
	if auditActor, err := audit.ActorFromIdentity(actor); err == nil {
		properties["actor"] = auditActor
	}
	return properties
}

func (a secretRequestDependencies) record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any) {
	Resolve[*telemetryservice.Service](a.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: event, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: properties,
	})
}

func (a secretRequestDependencies) SecretRequestCreated(ctx context.Context, actor *auth.Identity, name *string) {
	properties := secretRequestAnalyticsProperties(ctx, actor)
	if name != nil {
		properties["secretRequestName"] = *name
	}
	a.record(ctx, actor, telemetrymodels.EventSecretRequestCreated, properties)
}

func (a secretRequestDependencies) SecretRequestDeleted(ctx context.Context, actor *auth.Identity) {
	a.record(ctx, actor, telemetrymodels.EventSecretRequestDeleted, secretRequestAnalyticsProperties(ctx, actor))
}
