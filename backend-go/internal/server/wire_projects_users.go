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
