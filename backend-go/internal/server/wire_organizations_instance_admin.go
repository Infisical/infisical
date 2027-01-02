package server

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	organizationsmodels "github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (a organizationLifecycle) HasOrgMembership(ctx context.Context, orgID, userID uuid.UUID) (bool, error) {
	var found bool
	// Guards the admin grant that follows, so it reads the primary.
	err := pgtx.PoolConn(a.w.Infra.DB).Reader(pgtx.Primary).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships
		WHERE scope = 'organization' AND "scopeOrgId" = @org AND "actorUserId" = @user)`,
		pgx.NamedArgs{"org": orgID, "user": userID}).Scan(&found)
	if err != nil {
		return false, orgLifecycleDBError("find organization membership", err)
	}
	return found, nil
}

func (a organizationLifecycle) GrantOrgAdmin(ctx context.Context, orgID, userID uuid.UUID) (*organizationsmodels.Membership, error) {
	m := organizationsmodels.Membership{Role: orgpermission.RoleAdmin}
	err := pgtx.PoolConn(a.w.Infra.DB).Writer().QueryRow(ctx, `WITH member AS (
		INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", status)
		VALUES ('organization', @org, @user, 'accepted')
		RETURNING id, status, "inviteEmail", "isActive", "lastInvitedAt", "lastLoginAuthMethod", "lastLoginTime", "createdAt", "updatedAt"
	), role AS (
		INSERT INTO membership_roles ("membershipId", role) SELECT id, @role FROM member
	) SELECT * FROM member`, pgx.NamedArgs{"org": orgID, "user": userID, "role": orgpermission.RoleAdmin}).Scan(
		&m.ID, &m.Status, &m.InviteEmail, &m.IsActive, &m.LastInvitedAt, &m.LastLoginAuthMethod, &m.LastLoginTime, &m.CreatedAt, &m.UpdatedAt)
	if err != nil {
		return nil, orgLifecycleDBError("grant organization admin", err)
	}
	return &m, nil
}
