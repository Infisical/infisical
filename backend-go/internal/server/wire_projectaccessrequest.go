package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	notificationservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	parhandler "github.com/infisical/api/internal/domain/platform/projectaccessrequest/handler"
	parservice "github.com/infisical/api/internal/domain/platform/projectaccessrequest/service"
	parstore "github.com/infisical/api/internal/domain/platform/projectaccessrequest/store"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectsservice "github.com/infisical/api/internal/domain/platform/projects/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *parhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/projectaccessrequest",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := parservice.New(ctx, w.Logger, &parservice.Deps{
				Store:         parstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Projects:      accessRequestWiring{w},
				OrgPermission: accessRequestWiring{w},
				ProjectAccess: accessRequestWiring{w},
				Members:       accessRequestMembers{w.Infra.DB},
				Directory:     accessRequestMembers{w.Infra.DB},
				Notifications: accessRequestWiring{w},
				Mailer:        accessRequestWiring{w},
				SiteURL:       w.Infra.Config.SiteURL,
			})
			handler = parhandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/projects", func(r *route.Router) { handler.Register(r) })
		},
	})
}

type accessRequestWiring struct{ w *Wiring }

func (a accessRequestWiring) FindIncludingDeleted(ctx context.Context, id string) (*projectmodels.Project, error) {
	return Resolve[*projectsservice.Service](a.w, ProvidedProjects).FindIncludingDeleted(ctx, id)
}

// TODO(port): organizations — orgPermissionService.getOrgPermission for the project's org.
func (a accessRequestWiring) AssertRequestAccess(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) error {
	scoped := *actor
	scoped.OrgID = orgID
	return orgAuditLogRules{a.w.Services.Platform.Permission}.assert(ctx, &scoped, "request-access", "project")
}

func (a accessRequestWiring) HasProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) bool {
	_, err := a.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	return err == nil
}

func (a accessRequestWiring) CreateUserNotifications(ctx context.Context, n []notificationservice.CreateInput) error {
	return Resolve[*notificationservice.Service](a.w, InAppNotificationsService).CreateUserNotifications(ctx, n)
}

func (a accessRequestWiring) SendMail(ctx context.Context, m mail.Message) (mail.Result, error) {
	return Resolve[mail.Mailer](a.w, Mailer).SendMail(ctx, m)
}


// TODO(port): access-control, user-accounts, organizations — reads their tables directly until
// projectMembershipDAL.findAllProjectMembers, roleDAL, userDAL and orgDAL have Go owners.
type accessRequestMembers struct{ db pg.DB }

func (m accessRequestMembers) ListUserMembers(ctx context.Context, projectID string) ([]parservice.Member, error) {
	rows, err := m.db.Replica().Query(ctx, `
		SELECT u.id, coalesce(u.email, ''), r.role, coalesce(cr.slug, '')
		FROM memberships mem
		JOIN users u ON u.id = mem."actorUserId"
		JOIN membership_roles r ON r."membershipId" = mem.id
		LEFT JOIN roles cr ON cr.id = r."customRoleId"
		WHERE mem.scope = 'project' AND mem."scopeProjectId" = @projectId AND NOT u."isGhost"
		ORDER BY u.username, mem.id`, pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find all project members").WithErrf("accessRequestMembers.ListUserMembers: %w", err)
	}
	defer rows.Close()
	var members []parservice.Member
	index := map[uuid.UUID]int{}
	for rows.Next() {
		var id uuid.UUID
		var email string
		var role parservice.MemberRole
		if err := rows.Scan(&id, &email, &role.Role, &role.CustomRoleSlug); err != nil {
			return nil, errutil.DatabaseErr("Failed to find all project members").WithErrf("accessRequestMembers.ListUserMembers: %w", err)
		}
		i, ok := index[id]
		if !ok {
			i = len(members)
			index[id] = i
			members = append(members, parservice.Member{UserID: id, Email: email})
		}
		members[i].Roles = append(members[i].Roles, role)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find all project members").WithErrf("accessRequestMembers.ListUserMembers: %w", err)
	}
	return members, nil
}

func (m accessRequestMembers) CustomRolesThatCanAddMembers(ctx context.Context, projectID string) ([]string, error) {
	rows, err := m.db.Replica().Query(ctx, `SELECT slug, permissions::text FROM roles WHERE "projectId" = $1`, projectID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find roles").WithErrf("accessRequestMembers.CustomRolesThatCanAddMembers: %w", err)
	}
	defer rows.Close()
	var slugs []string
	for rows.Next() {
		var slug string
		var rules *string
		if err := rows.Scan(&slug, &rules); err != nil {
			return nil, errutil.DatabaseErr("Failed to find roles").WithErrf("accessRequestMembers.CustomRolesThatCanAddMembers: %w", err)
		}
		if orgRolesCan([]orgRole{{Role: "custom", Permissions: rules}}, "create", "member") {
			slugs = append(slugs, slug)
		}
	}
	return slugs, rows.Err()
}

func (m accessRequestMembers) FindUser(ctx context.Context, id uuid.UUID) (*parservice.User, error) {
	var u parservice.User
	err := m.db.Replica().QueryRow(ctx, `SELECT email, username, "firstName", "lastName" FROM users WHERE id = $1`, id).
		Scan(&u.Email, &u.Username, &u.FirstName, &u.LastName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // the service reports the missing user
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find user").WithErrf("accessRequestMembers.FindUser: %w", err)
	}
	return &u, nil
}

func (m accessRequestMembers) OrgName(ctx context.Context, orgID uuid.UUID) (string, error) {
	var name string
	err := m.db.Replica().QueryRow(ctx, `SELECT name FROM organizations WHERE id = $1`, orgID).Scan(&name)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.DatabaseErr("Failed to find organization").WithErrf("accessRequestMembers.OrgName: %w", err)
	}
	return name, nil
}
