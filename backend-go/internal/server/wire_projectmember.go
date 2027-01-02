package server

import (
	"context"

	"github.com/infisical/gocasl"

	projectmemberhandler "github.com/infisical/api/internal/domain/platform/projectmember/handler"
	projectmemberservice "github.com/infisical/api/internal/domain/platform/projectmember/service"
	projectmemberstore "github.com/infisical/api/internal/domain/platform/projectmember/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *projectmemberhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/projectmember",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := projectmemberservice.New(ctx, w.Logger, &projectmemberservice.Deps{
				Store:             projectmemberstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Usernames:         storedUsernames{},
				OrgPermission:     projectMemberOrgPermission{w.Services.Platform.Permission},
				ProjectPermission: projectMemberPermission{w.Services.Platform.Permission},
			})
			Provide(w, "platform/projectmember", svc)
			handler = projectmemberhandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/projects", handler.Register)
			w.Router.Route("/api/v1/workspace", handler.RegisterWorkspaceV1)
			w.Router.Route("/api/v2/workspace", handler.RegisterWorkspaceV2)
			w.Router.Route("/api/v1/projects", handler.RegisterIdentityMemberships)
			w.Router.Route("/api/v2/workspace", handler.RegisterDeprecatedIdentityMemberships)
			w.Router.Route("/api/v1/organization", handler.RegisterOrganizationIdentityMemberships)
			w.Router.Route("/api/v1/additional-privilege/identity", handler.RegisterIdentityPrivileges)
		},
	})
}

type projectMemberPermission struct{ permission *permission.Service }

func (p projectMemberPermission) AssertReadMembers(ctx context.Context, actor *auth.Identity, projectID string) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return err
	}
	if !gocasl.Can(result.Permission.Ability, project.MemberActionRead, project.MemberSubject{}) {
		return errutil.Forbidden("You are not allowed to read on %s", project.SubMember).WithName("PermissionDenied")
	}
	return nil
}

// projectMemberOrgPermission checks the Member subject against the actor's organization grants.
// TODO(port): organizations — replace with the organization permission service once it is ported.
type projectMemberOrgPermission struct{ permission *permission.Service }

func (p projectMemberOrgPermission) AssertReadMembers(ctx context.Context, actor *auth.Identity) error {
	return orgAuditLogRules(p).assert(ctx, actor, "read", "member")
}

// storedUsernames accepts an identifier only when it is the stored username.
// TODO(port): the federated account service resolves SSO identifiers (an IdP subject or alias)
// to the member's username; until it is ported those identifiers find no membership.
type storedUsernames struct{}

func (storedUsernames) Canonical(_ context.Context, _, identifier string) (string, error) {
	return identifier, nil
}
