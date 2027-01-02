package server

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/handler"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/service"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var h *handler.Handler
	RegisterDomain(Domain{
		Name: "platform/additionalprivilege",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			privileges := accessservice.NewPrivileges(accessservice.PrivilegesDeps{
				Privileges: accessstore.NewPrivilegesPostgres(conn),
				Runner: pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) accessservice.PrivilegeStores {
					return accessservice.PrivilegeStores{Privileges: accessstore.NewPrivilegesPostgres(conn)}
				}),
				DeletedGrants: store.NewApprovalGrants(w.Infra.DB),
			})
			h = handler.New(service.New(ctx, w.Logger, &service.Deps{
				Store: store.NewPostgres(conn), Reader: privileges, Writer: privileges,
				Permission: identityPrivilegePermission{w, conn}, Memberships: identityPrivilegeMemberships{accessstore.NewMembershipsPostgres(conn)},
				Plan: groupDeletePlan{w},
			}))
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/additional-privilege/identity", h.Register) },
	})
}

type identityPrivilegeMemberships struct{ repo accessstore.Memberships }

func (m identityPrivilegeMemberships) HasDirectMembership(ctx context.Context, orgID uuid.UUID, projectID string, holder access.Actor, projectOnly bool) (bool, error) {
	rows, err := m.repo.FindDirectInProject(ctx, orgID, projectID, holder, pgtx.Replica)
	if err != nil {
		return false, err
	}
	if !projectOnly {
		return len(rows) > 0, nil
	}
	for _, row := range rows {
		if row.IsInScope(access.ProjectScope(orgID, projectID)) {
			return true, nil
		}
	}
	return false, nil
}

type identityPrivilegePermission struct {
	w    *Wiring
	conn pgtx.Conn
}

func (p identityPrivilegePermission) Rules(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	ability, err := (groupProjectWritePermission{p.w}).GetProjectRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if _, limited := actor.DelegatedOAuthScopes(); limited {
		// No delegated project scope includes the identity subject.
		return casl.NewAbility(nil)
	}
	return ability, nil
}

func (p identityPrivilegePermission) AssertFolderGrantBoundaryAvailable(ctx context.Context, actor *auth.Identity, projectID string) error {
	grants, err := Resolve[*accessservice.ActorGrants](p.w, ActorGrantsServiceName).Get(ctx, access.Actor{Kind: access.ActorKind(actor.Actor), ID: actor.ActorID}, access.ProjectScope(actor.OrgID, projectID))
	if err != nil {
		return err
	}
	if grants.HasActiveBuiltInRole(project.RoleAdmin, time.Now()) {
		return nil
	}
	// TODO(port): secrets — layer the folder grant rules before evaluating a legacy privilege boundary.
	var hasGrant bool
	err = p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT EXISTS(
  SELECT 1 FROM additional_privileges WHERE "projectId"=@project AND "folderId" IS NOT NULL
  AND ("actorUserId"=@actor AND @kind='user' OR "actorIdentityId"=@actor AND @kind='identity')
  AND (NOT "isTemporary" OR "temporaryAccessEndTime">now()))`, pgx.NamedArgs{"project": projectID, "actor": actor.ActorID, "kind": string(actor.Actor)}).Scan(&hasGrant)
	if err != nil {
		return errutil.DatabaseErr("Find active project folder grants").WithErr(err)
	}
	if hasGrant {
		return errutil.NotImplemented("Additional privileges with legacy folder grant boundaries are not implemented")
	}
	return nil
}
