package store

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (s *postgres) FindOrgGroupWithRoles(ctx context.Context, orgID, groupID uuid.UUID) (*models.OrgGroup, []string, error) {
	// This lookup bounds a write; use the primary so a just-changed role is visible.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT g.name, g.slug, g."orgId", g."createdAt", g."updatedAt", COALESCE(r.slug, mr.role),
		       mr."isTemporary", mr."temporaryAccessEndTime"
		FROM groups g JOIN memberships m ON m."actorGroupId" = g.id
		LEFT JOIN membership_roles mr ON mr."membershipId" = m.id
		LEFT JOIN roles r ON r.id = mr."customRoleId"
		WHERE g.id = @groupId AND m."scopeOrgId" = @orgId AND m.scope = 'organization'
		ORDER BY mr."createdAt", mr.id`, pgx.NamedArgs{"orgId": orgID, "groupId": groupID})
	if err != nil {
		return nil, nil, listErr("FindOrgGroupWithRoles", err)
	}
	defer rows.Close()

	var group *models.OrgGroup
	var roles []string
	now := time.Now()
	for rows.Next() {
		var g models.OrgGroup
		var role *string
		var temporary *bool
		var end *time.Time
		g.ID = groupID
		if err := rows.Scan(&g.Name, &g.Slug, &g.OwnerOrgID, &g.CreatedAt, &g.UpdatedAt, &role, &temporary, &end); err != nil {
			return nil, nil, listErr("FindOrgGroupWithRoles", err)
		}
		group = &g
		if role != nil && *role != "no-access" && access.RestoreTemporaryAccess(temporary != nil && *temporary, end).IsActive(now) && !slices.Contains(roles, *role) {
			roles = append(roles, *role)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, listErr("FindOrgGroupWithRoles", err)
	}
	return group, roles, nil
}

func (s *postgres) HasDirectOrgIdentity(ctx context.Context, orgID, identityID uuid.UUID) (bool, error) {
	return s.identityExists(ctx, "HasDirectOrgIdentity", `
		SELECT EXISTS (SELECT 1 FROM memberships
			WHERE scope = 'organization' AND "scopeOrgId" = @orgId AND "actorIdentityId" = @identityId)
	`, pgx.NamedArgs{"orgId": orgID, "identityId": identityID})
}

func (s *postgres) ChangesIdentityOrgAccess(ctx context.Context, groupID, identityID uuid.UUID) (bool, error) {
	return s.identityExists(ctx, "ChangesIdentityOrgAccess", `
		SELECT EXISTS (SELECT 1 FROM memberships g
			WHERE g.scope = 'organization' AND g."actorGroupId" = @groupId
			  AND NOT EXISTS (SELECT 1 FROM memberships i
				WHERE i.scope = 'organization' AND i."scopeOrgId" = g."scopeOrgId"
				  AND i."actorIdentityId" = @identityId AND (i.status IS NULL OR i.status = 'accepted')))
	`, pgx.NamedArgs{"groupId": groupID, "identityId": identityID})
}

func (s *postgres) identityExists(ctx context.Context, op, query string, args pgx.NamedArgs) (bool, error) {
	var exists bool
	// A stale result could admit a removed identity or skip a required version bump.
	if err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, query, args).Scan(&exists); err != nil {
		return false, listErr(op, err)
	}
	return exists, nil
}
