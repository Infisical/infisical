package server

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// TODO(port): memberships-groups — projectMembershipDAL.findAllProjectMembers and
// groupProjectDAL.findAllProjectGroupMembers, read directly until that unit owns them.
type projectUsers struct{ db pg.DB }

const projectUserColumns = `
	u.id, u.email, u.username, u."firstName", u."lastName", p.name,
	coalesce(om."isActive", true), coalesce(om.status = 'invited', false),
	mr.id, mr.role, mr."customRoleId", cr.name, cr.slug, mr."isTemporary", mr."temporaryMode",
	mr."temporaryRange", mr."temporaryAccessStartTime", mr."temporaryAccessEndTime"`

const projectUserJoins = `
	JOIN projects p ON p.id = m."scopeProjectId"
	JOIN membership_roles mr ON mr."membershipId" = m.id
	LEFT JOIN roles cr ON cr.id = mr."customRoleId"
	LEFT JOIN memberships om ON om."actorUserId" = u.id AND om.scope = 'organization' AND om."scopeOrgId" = p."orgId"`

func (s projectUsers) ListDirect(ctx context.Context, projectID string, roles []string) ([]pmservice.ProjectUser, error) {
	users, err := s.query(ctx, `SELECT m.id, `+projectUserColumns+`
		FROM memberships m JOIN users u ON u.id = m."actorUserId"`+projectUserJoins+`
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND NOT u."isGhost"
		AND (coalesce(cardinality(@roles::text[]), 0) = 0 OR EXISTS (
			SELECT 1 FROM membership_roles fr LEFT JOIN roles frc ON frc.id = fr."customRoleId"
			WHERE fr."membershipId" = m.id AND (fr.role = ANY(@roles) OR frc.slug = ANY(@roles))))
		ORDER BY u.username, m.id, mr.id`, pgx.NamedArgs{"projectId": projectID, "roles": roles}, false)
	for i := range users {
		slices.SortStableFunc(users[i].Roles, func(a, b pmservice.ProjectUserRole) int {
			return cmp.Compare(roleSortKey(a), roleSortKey(b))
		})
	}
	return users, err
}

func roleSortKey(r pmservice.ProjectUserRole) string {
	if r.CustomRoleName != nil && *r.CustomRoleName != "" {
		return strings.ToLower(*r.CustomRoleName)
	}
	return strings.ToLower(r.Role)
}

func (s projectUsers) ListThroughGroups(ctx context.Context, projectID string) ([]pmservice.ProjectUser, error) {
	return s.query(ctx, `SELECT ugm.id, `+projectUserColumns+`
		FROM user_group_membership ugm
		JOIN memberships m ON m."actorGroupId" = ugm."groupId"
		JOIN users u ON u.id = ugm."userId"`+projectUserJoins+`
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND NOT u."isGhost"
		ORDER BY ugm.id, mr.id`, pgx.NamedArgs{"projectId": projectID}, true)
}

func (s projectUsers) query(ctx context.Context, sql string, args pgx.NamedArgs, viaGroup bool) ([]pmservice.ProjectUser, error) {
	rows, err := s.db.Replica().Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Find all project members").WithErrf("projectUsers.query: %w", err)
	}
	defer rows.Close()
	users := []pmservice.ProjectUser{}
	index := map[uuid.UUID]int{}
	for rows.Next() {
		var u pmservice.ProjectUser
		var r pmservice.ProjectUserRole
		var start, end *time.Time
		if err := rows.Scan(&u.ID, &u.UserID, &u.Email, &u.Username, &u.FirstName, &u.LastName, &u.ProjectName,
			&u.OrgMembershipActive, &u.OrgMembershipPending, &r.ID, &r.Role, &r.CustomRoleID, &r.CustomRoleName,
			&r.CustomRoleSlug, &r.IsTemporary, &r.TemporaryMode, &r.TemporaryRange, &start, &end); err != nil {
			return nil, errutil.DatabaseErr("Find all project members").WithErrf("projectUsers.query: %w", err)
		}
		r.TemporaryAccessStartTime, r.TemporaryAccessEndTime = start, end
		i, ok := index[u.ID]
		if !ok {
			u.IsGroupMember = viaGroup
			i = len(users)
			index[u.ID] = i
			users = append(users, u)
		}
		users[i].Roles = append(users[i].Roles, r)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Find all project members").WithErrf("projectUsers.query: %w", err)
	}
	return users, nil
}

// TODO(port): secrets-crud — secretValueTrackingService.enableForProject / getProjectStatus and the
// secret blind index backfill queue have no Go owner yet.
type projectBlindIndex struct{}

func (projectBlindIndex) EnableForProject(context.Context, *auth.Identity, string) error {
	return errutil.NotImplemented("Secret blind indexing is not supported yet")
}

func (projectBlindIndex) ProjectStatus(context.Context, *auth.Identity, string) (*pmservice.BlindIndexStatus, error) {
	return nil, errutil.NotImplemented("Secret blind indexing is not supported yet")
}

// TODO(port): service tokens — serviceTokenDAL.find({ projectId }), read directly until the service
// token capability is ported.
type projectServiceTokens struct{ db pg.DB }

func (s projectServiceTokens) ListByProject(ctx context.Context, projectID string) ([]pmservice.ServiceToken, error) {
	rows, err := s.db.Replica().Query(ctx, `
		SELECT id, name, scopes, permissions, "lastUsed", "expiresAt", "createdAt", "updatedAt", "createdBy",
			"projectId", "expiryNotificationSent"
		FROM service_tokens WHERE "projectId" = $1 ORDER BY "createdAt" DESC`, projectID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find service tokens").WithErrf("projectServiceTokens.ListByProject: %w", err)
	}
	tokens, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (pmservice.ServiceToken, error) {
		var t pmservice.ServiceToken
		var scopes []byte
		err := r.Scan(&t.ID, &t.Name, &scopes, &t.Permissions, &t.LastUsed, &t.ExpiresAt, &t.CreatedAt, &t.UpdatedAt,
			&t.CreatedBy, &t.ProjectID, &t.ExpiryNotificationSent)
		t.Scopes = scopes
		return t, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find service tokens").WithErrf("projectServiceTokens.ListByProject: %w", err)
	}
	return tokens, nil
}

// TODO(port): integrations — integrationDAL.findByProjectId and integrationAuthDAL.find({ projectId }),
// read directly until the native integrations capability is ported.
type projectIntegrations struct{ db pg.DB }

func (s projectIntegrations) ListByProject(ctx context.Context, projectID string) ([]pmservice.Integration, error) {
	rows, err := s.db.Replica().Query(ctx, `
		SELECT i.id, i."isActive", i.url, i.app, i."appId", i."targetEnvironment", i."targetEnvironmentId",
			i."targetService", i."targetServiceId", i.owner, i.path, i.region, i.scope, i.integration, i.metadata,
			i."integrationAuthId", e.id, i."secretPath", i."createdAt", i."updatedAt", i."lastUsed", i."isSynced",
			i."syncMessage", i."lastSyncJobId", e.name, e.slug
		FROM integrations i JOIN project_environments e ON i."envId" = e.id
		WHERE e."projectId" = $1 AND e."deleteAfter" IS NULL`, projectID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find integrations").WithErrf("projectIntegrations.ListByProject: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (pmservice.Integration, error) {
		var i pmservice.Integration
		var metadata []byte
		err := r.Scan(&i.ID, &i.IsActive, &i.URL, &i.App, &i.AppID, &i.TargetEnvironment, &i.TargetEnvironmentID,
			&i.TargetService, &i.TargetServiceID, &i.Owner, &i.Path, &i.Region, &i.Scope, &i.Integration, &metadata,
			&i.IntegrationAuthID, &i.EnvID, &i.SecretPath, &i.CreatedAt, &i.UpdatedAt, &i.LastUsed, &i.IsSynced,
			&i.SyncMessage, &i.LastSyncJobID, &i.EnvName, &i.EnvSlug)
		i.Metadata = metadata
		return i, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find integrations").WithErrf("projectIntegrations.ListByProject: %w", err)
	}
	return list, nil
}

func (s projectIntegrations) ListAuthsByProject(ctx context.Context, projectID string) ([]pmservice.IntegrationAuth, error) {
	rows, err := s.db.Replica().Query(ctx, `
		SELECT id, "projectId", integration, "teamId", url, namespace, "accountId", metadata, "createdAt", "updatedAt"
		FROM integration_auths WHERE "projectId" = $1`, projectID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find integration auths").WithErrf("projectIntegrations.ListAuthsByProject: %w", err)
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (pmservice.IntegrationAuth, error) {
		var a pmservice.IntegrationAuth
		var metadata []byte
		err := r.Scan(&a.ID, &a.ProjectID, &a.Integration, &a.TeamID, &a.URL, &a.Namespace, &a.AccountID, &metadata,
			&a.CreatedAt, &a.UpdatedAt)
		a.Metadata = metadata
		return a, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find integration auths").WithErrf("projectIntegrations.ListAuthsByProject: %w", err)
	}
	return list, nil
}

// TODO(port): folders — projectEnvDAL.find and folderDAL.find({ envId in, isReserved: false }) behind
// folderService.getProjectEnvironmentsFolders, read directly until the folders capability is ported.
type projectFolderTree struct{ db pg.DB }

func (s projectFolderTree) ListEnvironments(ctx context.Context, projectID string, envSlug *string) ([]pmservice.TreeEnvironment, error) {
	rows, err := s.db.Replica().Query(ctx, `
		SELECT id, name, slug, position, "projectId", "createdAt", "updatedAt", "deleteAfter", "softDeletedAt",
			"deletedByUserId", "deletedByIdentityId"
		FROM project_environments
		WHERE "projectId" = $1 AND ($2::text IS NULL OR slug = $2) AND "deleteAfter" IS NULL`, projectID, envSlug)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find environments").WithErrf("projectFolderTree.ListEnvironments: %w", err)
	}
	envs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (pmservice.TreeEnvironment, error) {
		var e pmservice.TreeEnvironment
		err := r.Scan(&e.ID, &e.Name, &e.Slug, &e.Position, &e.ProjectID, &e.CreatedAt, &e.UpdatedAt, &e.DeleteAfter,
			&e.SoftDeletedAt, &e.DeletedByUserID, &e.DeletedByIdentityID)
		return e, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find environments").WithErrf("projectFolderTree.ListEnvironments: %w", err)
	}
	return envs, nil
}

func (s projectFolderTree) ListFolders(ctx context.Context, envIDs []string) ([]pmservice.TreeFolder, error) {
	rows, err := s.db.Replica().Query(ctx, `
		SELECT id, name, version, "createdAt", "updatedAt", "envId", "parentId", "isReserved", description,
			"lastSecretModified"
		FROM secret_folders WHERE "envId" = ANY($1::uuid[]) AND "isReserved" = false`, envIDs)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folders").WithErrf("projectFolderTree.ListFolders: %w", err)
	}
	folders, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (pmservice.TreeFolder, error) {
		var f pmservice.TreeFolder
		err := r.Scan(&f.ID, &f.Name, &f.Version, &f.CreatedAt, &f.UpdatedAt, &f.EnvID, &f.ParentID, &f.IsReserved,
			&f.Description, &f.LastSecretModified)
		return f, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folders").WithErrf("projectFolderTree.ListFolders: %w", err)
	}
	return folders, nil
}
