package server

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	servicetokenhandler "github.com/infisical/api/internal/domain/platform/servicetoken/handler"
	servicetokenservice "github.com/infisical/api/internal/domain/platform/servicetoken/service"
	servicetokenstore "github.com/infisical/api/internal/domain/platform/servicetoken/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *servicetokenhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/servicetoken",
		Build: func(_ context.Context, w *Wiring) error {
			svc := servicetokenservice.New(servicetokenservice.Deps{
				Tokens:       servicetokenstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permissions:  serviceTokenPermissions{w.Services.Platform.Permission},
				Environments: serviceTokenEnvironments{w.Infra.DB},
				Limits:       serviceTokenLimits{w},
				Users:        serviceTokenUsers{w.Infra.DB},
				SaltRounds:   w.Infra.Config.SaltRounds,
			})
			handler = servicetokenhandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/service-token", handler.Register)
		},
	})
}

type serviceTokenPermissions struct{ permission *permission.Service }

func (p serviceTokenPermissions) SecretsPermission(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	return result.Permission.Rules, nil
}

// TODO(port): secrets-manager environments. Counts the project's environments directly.
type serviceTokenEnvironments struct{ db pg.DB }

func (e serviceTokenEnvironments) CountBySlugs(ctx context.Context, projectID string, slugs []string) (int, error) {
	var count int
	err := e.db.Replica().QueryRow(ctx,
		`SELECT COUNT(*) FROM project_environments WHERE "projectId" = @projectId AND slug = ANY(@slugs)`,
		pgx.NamedArgs{"projectId": projectID, "slugs": slugs}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Find project environments").WithErr(err)
	}
	return count, nil
}

type serviceTokenLimits struct{ w *Wiring }

func (l serviceTokenLimits) ResourceLimits(ctx context.Context, orgID string) licensemodels.ResourceLimits {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID)
}

// TODO(port): user-accounts. Reads the creator straight from the users table.
type serviceTokenUsers struct{ db pg.DB }

func (u serviceTokenUsers) FindCreator(ctx context.Context, userID string) (*servicetokenservice.Creator, error) {
	var (
		creator servicetokenservice.Creator
		devices []byte
	)
	err := u.db.Replica().QueryRow(ctx,
		`SELECT id::text, "authMethods", "createdAt", "updatedAt", devices, email, "firstName", "lastName" FROM users WHERE id::text = @id`,
		pgx.NamedArgs{"id": userID}).
		Scan(&creator.ID, &creator.AuthMethods, &creator.CreatedAt, &creator.UpdatedAt, &devices, &creator.Email, &creator.FirstName, &creator.LastName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // a missing row is not an error
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find service token creator").WithErr(err)
	}
	if devices != nil {
		creator.Devices = json.RawMessage(devices)
	}
	return &creator, nil
}
