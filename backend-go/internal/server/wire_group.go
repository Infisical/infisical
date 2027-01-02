package server

import (
	"context"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/gocasl"

	grouphandler "github.com/infisical/api/internal/domain/platform/group/handler"
	groupservice "github.com/infisical/api/internal/domain/platform/group/service"
	groupstore "github.com/infisical/api/internal/domain/platform/group/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const orgSubjectGroups = "groups"

// groupOrgPermission checks the Groups subject against the actor's organization grants.
// TODO(port): organizations — replace with the organization permission service once it is ported.
type groupOrgPermission struct{ permission *permission.Service }

func (p groupOrgPermission) AssertGroups(ctx context.Context, actor *auth.Identity, action groupservice.Action) error {
	return orgAuditLogRules(p).assert(ctx, actor, string(action), orgSubjectGroups)
}

func init() {
	var handler *grouphandler.Handler
	RegisterDomain(Domain{
		Name: "platform/group",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := groupservice.New(ctx, w.Logger, &groupservice.Deps{
				Store:             groupstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				OrgPermission:     groupOrgPermission{w.Services.Platform.Permission},
				ProjectPermission: groupProjectPermission{w.Services.Platform.Permission},
			})
			Provide(w, "platform/group", svc)
			handler = grouphandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/groups", handler.Register)
			w.Router.Route("/api/v1/organization", handler.RegisterOrganization)
			w.Router.Route("/api/v1/projects", handler.RegisterProjects)
			w.Router.Route("/api/v2/workspace", handler.RegisterDeprecatedProjects)
			w.Router.Route("/api/v1/projects/{projectId}/memberships", handler.RegisterProjectMemberships)
		},
	})
}

type groupProjectPermission struct{ permission *permission.Service }

func (p groupProjectPermission) AssertGroups(ctx context.Context, actor *auth.Identity, projectID string, action groupservice.Action) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return err
	}
	actions := map[groupservice.Action]gocasl.ActionFor[project.GroupSubject]{
		groupservice.ActionRead: project.GroupActionRead,
	}
	if !gocasl.Can(result.Permission.Ability, actions[action], project.GroupSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubGroups).WithName("PermissionDenied")
	}
	return nil
}
