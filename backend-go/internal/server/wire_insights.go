package server

import (
	"context"

	"github.com/google/uuid"

	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	insightshandler "github.com/infisical/api/internal/domain/secretsmanager/insights/handler"
	insightsservice "github.com/infisical/api/internal/domain/secretsmanager/insights/service"
	insightsstore "github.com/infisical/api/internal/domain/secretsmanager/insights/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cache"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *insightshandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/insights",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			svc := insightsservice.New(ctx, w.Logger, &insightsservice.Deps{
				Store:                 insightsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permissions:           insightsPermissions{w: w, secrets: integrationPermission{w: w, db: w.Infra.DB}},
				Plans:                 insightsPlans{w},
				Keys:                  insightsKeys{w},
				Cache:                 cache.New(w.Infra.KeyStore, w.Logger, nil),
				CacheTTL:              w.Infra.KeyStore,
				AuditLogsInClickHouse: cfg.ClickhouseAuditLogEnabled && cfg.ClickhouseURL != "",
			})
			handler = insightshandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/insights", handler.Register)
		},
	})
}

type insightsPermissions struct {
	w       *Wiring
	secrets integrationPermission
}

type insightsProjectAccess struct{ rules *casl.Ability }

func (a insightsProjectAccess) Assert(action, subject string) error {
	return a.rules.Assert(action, subject, nil)
}
func (a insightsProjectAccess) Can(action, subject string) bool {
	return a.rules.Can(action, subject, nil)
}

func (p insightsPermissions) Project(ctx context.Context, actor *auth.Identity, projectID string) (insightsservice.ProjectAccess, error) {
	rules, err := p.secrets.secretsRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return insightsProjectAccess{rules: rules}, nil
}

func (p insightsPermissions) Org(ctx context.Context, actor *auth.Identity) (insightsservice.OrgAccess, error) {
	perm, err := Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return nil, err
	}
	return subjectChecker{rules: perm.Ability, subject: string(orgpermission.SubjectSecretsManagementInsights)}, nil
}

type insightsPlans struct{ w *Wiring }

func (p insightsPlans) has(ctx context.Context, orgID uuid.UUID, feature licensemodels.PlanFeature) bool {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID.String()).Has(feature)
}

func (p insightsPlans) HasInsights(ctx context.Context, orgID uuid.UUID) bool {
	return p.has(ctx, orgID, licensemodels.FeatureSecretAccessInsights)
}

func (p insightsPlans) HasHoneyTokens(ctx context.Context, orgID uuid.UUID) bool {
	return p.has(ctx, orgID, licensemodels.FeatureHoneyTokens)
}

type insightsKeys struct{ w *Wiring }

func (k insightsKeys) ProjectCipher(ctx context.Context, projectID string) (insightsservice.Cipher, error) {
	return Resolve[*kmsservice.DataKeys](k.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
}

func (k insightsKeys) OrgCipher(ctx context.Context, orgID uuid.UUID) (insightsservice.Cipher, error) {
	return Resolve[*kmsservice.DataKeys](k.w, KmsCoreDataKeys).OrganizationCipher(ctx, orgID)
}
