package server

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/trustedip/handler"
	"github.com/infisical/api/internal/domain/platform/trustedip/service"
	"github.com/infisical/api/internal/domain/platform/trustedip/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{
		Name: "platform/trustedip",
		Build: func(ctx context.Context, w *Wiring) error {
			a := trustedIPDependencies{w}
			svc := service.New(ctx, w.Logger, &service.Deps{
				Store: store.NewPostgres(pgtx.PoolConn(w.Infra.DB)), Permissions: a, Projects: a, Plans: a,
			})
			h = handler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/projects", h.Register) },
	})
}

type trustedIPDependencies struct{ w *Wiring }

func (a trustedIPDependencies) AssertTrustedIPs(ctx context.Context, actor *auth.Identity, projectID, action string) error {
	// The shared permission resolver still includes projects pending deletion.
	org, err := a.findActiveProjectOrg(ctx, projectID)
	if err != nil {
		return errutil.DatabaseErr("Failed to find project").WithName("Find project").WithErr(err)
	}
	if org == uuid.Nil {
		return errutil.NotFound("Project with %s not found", projectID)
	}
	result, err := a.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID, ActorAuthMethod: actor.AuthMethod,
		ActorOrgID: actor.OrgID, ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		var denied *errutil.Error
		if errors.As(err, &denied) && denied.Status == 403 &&
			strings.HasPrefix(denied.Message, "You are not a member of this project with ID ") {
			return errutil.Forbidden("%s", denied.Message).WithName("ProjectMembershipNotFound").WithErr(err)
		}
		return err
	}
	if _, delegated := actor.DelegatedOAuthScopes(); delegated {
		// No delegated project OAuth scope grants ip-allowlist.
		var narrowed casl.Ability
		return narrowed.Assert(action, project.SubIpAllowList, nil)
	}
	return result.Permission.Rules.Assert(action, project.SubIpAllowList, nil)
}

// TODO(port): projects. Use the project directory service when it is available.
func (a trustedIPDependencies) FindProjectOrg(ctx context.Context, projectID string) (uuid.UUID, error) {
	org, err := a.findActiveProjectOrg(ctx, projectID)
	if err != nil {
		return uuid.Nil, errutil.DatabaseErr("Failed to find project").WithName("Find by id").WithErr(err)
	}
	if org == uuid.Nil {
		return uuid.Nil, errutil.InternalServer("Project is missing after permission check")
	}
	return org, nil
}

func (a trustedIPDependencies) findActiveProjectOrg(ctx context.Context, projectID string) (uuid.UUID, error) {
	var org uuid.UUID
	err := a.w.Infra.DB.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id=@id AND "deleteAfter" IS NULL`,
		pgx.NamedArgs{"id": projectID}).Scan(&org)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, nil
	}
	return org, err
}

func (a trustedIPDependencies) GetPlan(ctx context.Context, org string) *license.Plan {
	return Resolve[*licenses.Service](a.w, licenseServiceName).GetPlan(ctx, org)
}

func (a trustedIPDependencies) GetResourceLimits(ctx context.Context, org string) license.ResourceLimits {
	return Resolve[*licenses.Service](a.w, licenseServiceName).GetResourceLimits(ctx, org)
}
