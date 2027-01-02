package server

import (
	"context"

	"github.com/google/uuid"

	incidentcontactshandler "github.com/infisical/api/internal/domain/platform/incidentcontacts/handler"
	incidentcontactsservice "github.com/infisical/api/internal/domain/platform/incidentcontacts/service"
	incidentcontactsstore "github.com/infisical/api/internal/domain/platform/incidentcontacts/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *incidentcontactshandler.Handler
	RegisterDomain(Domain{
		Name: "platform/incidentcontacts",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := incidentcontactsservice.New(ctx, w.Logger, &incidentcontactsservice.Deps{
				Store:      incidentcontactsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: incidentContactPermission{w},
				Limits:     incidentContactLimits{w},
			})
			handler = incidentcontactshandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/organization", handler.Register)
		},
	})
}

type incidentContactPermission struct{ w *Wiring }

func (p incidentContactPermission) AssertIncidentContacts(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, action incidentcontactsservice.Action) error {
	scope := orgpermission.ScopeParentOrganization
	if action == incidentcontactsservice.ActionRead {
		scope = orgpermission.ScopeAny
	}
	permission, err := Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, orgID, scope)
	if err != nil {
		return err
	}
	return permission.Assert(string(action), orgpermission.SubjectIncidentAccount, nil)
}

type incidentContactLimits struct{ w *Wiring }

func (l incidentContactLimits) MaxIncidentContactsPerOrg(ctx context.Context, rootOrgID uuid.UUID) (*int, error) {
	limits := Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, rootOrgID.String())
	return limits.Max(licensemodels.ResourceIncidentContactsPerOrg), nil
}
