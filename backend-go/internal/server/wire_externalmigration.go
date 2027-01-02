package server

import (
	"context"
	"time"

	"github.com/google/uuid"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	emhandler "github.com/infisical/api/internal/domain/platform/externalmigration/handler"
	emservice "github.com/infisical/api/internal/domain/platform/externalmigration/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/external-migration",
		Mount: func(w *Wiring) {
			svc := emservice.New(&emservice.Deps{
				OrgRoles: externalMigrationOrgRoles{w}, Doppler: externalMigrationConnections{w},
				HTTP: egress.Policy{}.HTTPClient(externalMigrationTimeout), DopplerURL: emservice.DopplerAPIURL,
			})
			w.Router.Route("/api/v3/external-migration", emhandler.New(svc).Register)
		},
	})
}

type externalMigrationOrgRoles struct{ w *Wiring }

func (o externalMigrationOrgRoles) IsOrgAdmin(ctx context.Context, actor *auth.Identity) (bool, error) {
	perm, err := Resolve[*orgpermission.Service](o.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return false, err
	}
	return perm.HasRole(orgpermission.RoleAdmin), nil
}

const externalMigrationTimeout = 30 * time.Second

type externalMigrationConnections struct{ w *Wiring }

func (c externalMigrationConnections) DopplerToken(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) (string, error) {
	connection, err := Resolve[*appconnservice.Service](c.w, AppConnections).Connect(ctx, actor, connectionID, appconnmodels.ProviderDoppler)
	if err != nil {
		return "", err
	}
	return connection.Credentials.String("apiToken"), nil
}
