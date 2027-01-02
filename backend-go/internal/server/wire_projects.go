package server

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	pmhandler "github.com/infisical/api/internal/domain/platform/projectmanagement/handler"
	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectsservice "github.com/infisical/api/internal/domain/platform/projects/service"
	projectsstore "github.com/infisical/api/internal/domain/platform/projects/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ProvidedProjects is the name other domains Resolve the Projects Core service under.
const ProvidedProjects = "platform/projects"

func init() {
	var handler *pmhandler.Handler
	RegisterDomain(Domain{
		Name: "platform/projects",
		Build: func(ctx context.Context, w *Wiring) error {
			projects := projectsservice.New(ctx, w.Logger, &projectsservice.Deps{
				Store: projectsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) projectsservice.Stores {
					return projectsservice.Stores{Projects: projectsstore.NewPostgres(c)}
				}),
			})
			Provide(w, ProvidedProjects, projects)

			management := pmservice.New(ctx, w.Logger, &pmservice.Deps{
				Projects:      projects,
				OrgPermission: projectOrgPermission{orgAuditLogRules{w.Services.Platform.Permission}},
				ProjectAccess: projectAccess{w.Services.Platform.Permission},
				Memberships:   projectMemberships{w.Infra.DB},
				Environments:  projectEnvironments{w.Infra.DB},
			})
			handler = pmhandler.New(management)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/projects", handler.Register) },
	})
}

type projectOrgPermission struct{ rules orgAuditLogRules }

func (p projectOrgPermission) AssertMember(ctx context.Context, actor *auth.Identity) error {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	roles, err := p.rules.roles(ctx, actor)
	if err != nil {
		return err
	}
	if len(roles) == 0 {
		return errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			actor.OrgID, actor.Actor)
	}
	return nil
}

func (p projectOrgPermission) AssertAccessAllProjects(ctx context.Context, actor *auth.Identity) error {
	return p.rules.assert(ctx, actor, "access-all-projects", "organization-admin-console")
}

type projectAccess struct{ permission *permission.Service }

// TODO(port): secrets — for a service token the TS service also applies folder grants
// (getProjectPermissionWithFolderGrants).
func (p projectAccess) AssertProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) error {
	_, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	return err
}

// TODO(port): access-control — membershipService.pageReachableProjects; queries its tables directly until it lands.
type projectMemberships struct{ db pg.DB }

func (m projectMemberships) PageReachableProjects(ctx context.Context, page pmservice.ReachablePage) ([]string, int, error) {
	if len(page.OrgIDs) == 0 {
		return []string{}, 0, nil
	}
	actorColumn, groupTable, groupActorColumn := `"actorIdentityId"`, "identity_group_membership", `"identityId"`
	if page.Member.IsUser {
		actorColumn, groupTable, groupActorColumn = `"actorUserId"`, "user_group_membership", `"userId"`
	}
	rows, err := m.db.Replica().Query(ctx, `
		WITH matching AS (
			SELECT p.id, p.name FROM projects p
			WHERE p."orgId" = ANY(@orgIds::uuid[]) AND p."deleteAfter" IS NULL AND (@type = '' OR p.type = @type)
				AND p.id IN (
					SELECT m."scopeProjectId" FROM memberships m
					WHERE m.scope = 'project' AND m."scopeProjectId" IS NOT NULL
						AND (m.`+actorColumn+` = @memberId OR m."actorGroupId" IN (
							SELECT g."groupId" FROM `+groupTable+` g WHERE g.`+groupActorColumn+` = @memberId)))
		)
		SELECT page.id, total.count
		FROM (SELECT count(*) AS count FROM matching) total
		LEFT JOIN LATERAL (
			SELECT id, name FROM matching ORDER BY lower(name) ASC, id ASC LIMIT @limit OFFSET @offset
		) page ON true
		ORDER BY lower(page.name) ASC, page.id ASC`,
		pgx.NamedArgs{
			"orgIds": page.OrgIDs, "type": string(page.Type), "memberId": page.Member.ID,
			"limit": page.Limit, "offset": page.Offset,
		})
	if err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list projects").WithErrf("projectMemberships.PageReachableProjects: %w", err)
	}
	defer rows.Close()
	ids, total := []string{}, 0
	for rows.Next() {
		var id *string
		if err := rows.Scan(&id, &total); err != nil {
			return nil, 0, errutil.DatabaseErr("Failed to list projects").WithErrf("projectMemberships.PageReachableProjects: %w", err)
		}
		if id != nil {
			ids = append(ids, *id)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, 0, errutil.DatabaseErr("Failed to list projects").WithErrf("projectMemberships.PageReachableProjects: %w", err)
	}
	return ids, total, nil
}

// TODO(port): organizations, access-control — organizationsService.listUserOrganizationsWithSubOrgs
// and membershipService.findOrgsWithActiveMembership; queries their tables directly until they land.
func (m projectMemberships) ActiveSubOrgIDs(ctx context.Context, userID, orgID uuid.UUID) ([]uuid.UUID, error) {
	// A sub-org counts when the user's own accepted row there is active, or, without one, when
	// a group of theirs holds an accepted, active row.
	rows, err := m.db.Replica().Query(ctx, `
		WITH reaching AS (
			SELECT m."scopeOrgId", m."actorUserId", m."isActive", m.status FROM memberships m
			WHERE m.scope = 'organization'
				AND (m."actorUserId" = @userId OR m."actorGroupId" IN (
					SELECT g."groupId" FROM user_group_membership g WHERE g."userId" = @userId))
		), accepted AS (
			SELECT * FROM reaching WHERE status = 'accepted' OR status IS NULL
		)
		SELECT o.id FROM organizations o
		JOIN organizations root ON root.id = o."rootOrgId"
		WHERE root.id = @orgId AND root."rootOrgId" IS NULL
			AND EXISTS (SELECT 1 FROM reaching r WHERE r."scopeOrgId" = root.id AND r."actorUserId" IS NOT NULL)
			AND CASE WHEN EXISTS (SELECT 1 FROM accepted a WHERE a."scopeOrgId" = o.id AND a."actorUserId" IS NOT NULL)
				THEN EXISTS (SELECT 1 FROM accepted a WHERE a."scopeOrgId" = o.id AND a."actorUserId" IS NOT NULL AND a."isActive")
				ELSE EXISTS (SELECT 1 FROM accepted a WHERE a."scopeOrgId" = o.id AND a."isActive")
			END
		ORDER BY o.id`, pgx.NamedArgs{"userId": userID, "orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organizations").WithErrf("projectMemberships.ActiveSubOrgIDs: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organizations").WithErrf("projectMemberships.ActiveSubOrgIDs: %w", err)
	}
	return ids, nil
}

// TODO(port): secrets — secretsEnvironmentService; queries project_environments directly until it lands.
type projectEnvironments struct{ db pg.DB }

func (e projectEnvironments) FindLive(ctx context.Context, projectIDs []string) (map[string][]pmservice.Environment, error) {
	byProject := map[string][]pmservice.Environment{}
	if len(projectIDs) == 0 {
		return byProject, nil
	}
	rows, err := e.db.Replica().Query(ctx, `
		SELECT "projectId", id, slug, name FROM project_environments
		WHERE "projectId" = ANY(@ids::text[]) AND "deleteAfter" IS NULL
		ORDER BY "projectId" ASC, position ASC`, pgx.NamedArgs{"ids": projectIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindLive: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var projectID string
		var env pmservice.Environment
		if err := rows.Scan(&projectID, &env.ID, &env.Slug, &env.Name); err != nil {
			return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindLive: %w", err)
		}
		byProject[projectID] = append(byProject[projectID], env)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindLive: %w", err)
	}
	return byProject, nil
}

func (e projectEnvironments) FindDeleted(ctx context.Context, projectID string) ([]pmservice.DeletedEnvironment, error) {
	rows, err := e.db.Replica().Query(ctx, `
		SELECT e.id, e.slug, e.name, e."deleteAfter", e."softDeletedAt",
			u.id, u.email, u.username, u."firstName", u."lastName", i.id, i.name
		FROM project_environments e
		LEFT JOIN users u ON e."deletedByUserId" = u.id
		LEFT JOIN identities i ON e."deletedByIdentityId" = i.id
		WHERE e."projectId" = @projectId AND e."deleteAfter" IS NOT NULL AND e."softDeletedAt" IS NOT NULL
		ORDER BY e.position ASC`, pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindDeleted: %w", err)
	}
	defer rows.Close()
	deleted := []pmservice.DeletedEnvironment{}
	for rows.Next() {
		var env pmservice.DeletedEnvironment
		var userID, identityID *uuid.UUID
		var user projectmodels.DeletedByView
		var identityName *string
		if err := rows.Scan(&env.ID, &env.Slug, &env.Name, &env.DeleteAfter, &env.SoftDeletedAt,
			&userID, &user.Email, &user.Username, &user.FirstName, &user.LastName, &identityID, &identityName); err != nil {
			return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindDeleted: %w", err)
		}
		switch {
		case userID != nil:
			user.Type, user.ID = projectmodels.DeletedByUser, *userID
			env.DeletedBy = &user
		case identityID != nil:
			by := projectmodels.DeletedByView{Type: projectmodels.DeletedByIdentity, ID: *identityID}
			if identityName != nil {
				by.Name = *identityName
			}
			env.DeletedBy = &by
		}
		deleted = append(deleted, env)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to load environments").WithErrf("projectEnvironments.FindDeleted: %w", err)
	}
	return deleted, nil
}
