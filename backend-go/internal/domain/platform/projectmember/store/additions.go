package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Additions interface {
	FindInviteTargets(ctx context.Context, orgID uuid.UUID, identifiers []string) ([]models.InviteTarget, error)
	FindOrgMembers(ctx context.Context, orgID uuid.UUID, ids []uuid.UUID) ([]*access.Membership, error)
	FindProjectMembers(ctx context.Context, scope access.Scope, ids []uuid.UUID) ([]*access.Membership, error)
	InsertMembership(ctx context.Context, member *access.Membership) error
	InsertLegacyProjectKey(ctx context.Context, projectID string, sender, receiver uuid.UUID, key models.LegacyProjectKey) error
}

func (s *postgres) FindInviteTargets(ctx context.Context, orgID uuid.UUID, identifiers []string) ([]models.InviteTarget, error) {
	// TODO(port): user-accounts, organizations — delegate alias and organization access resolution.
	const query = `
		SELECT i.identifier, u.id, u.username, u.email, u."firstName", u."lastName",
		       COALESCE(aliases.count, 0) > 1, dm."isActive", dm.status,
		       COALESCE(dm."isActive", EXISTS (
		           SELECT 1 FROM user_group_membership gm JOIN memberships m ON m."actorGroupId" = gm."groupId"
		           WHERE gm."userId" = u.id AND m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive"))
		FROM unnest(@ids::text[]) WITH ORDINALITY i(identifier, rank)
		JOIN organizations o ON o.id = @orgId
		LEFT JOIN users exact ON exact.username = i.identifier AND NOT exact."isGhost"
		LEFT JOIN LATERAL (
		    SELECT count(DISTINCT a."userId") AS count, min(a."userId"::text)::uuid AS id
		    FROM user_aliases a JOIN users aliased ON aliased.id = a."userId" AND NOT aliased."isGhost"
		    WHERE exact.id IS NULL AND i.identifier <> '' AND a."externalId" = i.identifier
		      AND a."orgId" IN (o.id, o."rootOrgId") AND a."aliasType" IN ('oidc', 'saml', 'ldap')
		) aliases ON true
		LEFT JOIN users u ON u.id = coalesce(exact.id, CASE WHEN aliases.count = 1 THEN aliases.id END) AND NOT u."isGhost"
		LEFT JOIN memberships dm ON dm."actorUserId" = u.id AND dm.scope = 'organization' AND dm."scopeOrgId" = @orgId
		ORDER BY i.rank`
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query, pgx.NamedArgs{"orgId": orgID, "ids": identifiers})
	if err != nil {
		return nil, queryErr("FindInviteTargets", err)
	}
	defer rows.Close()
	out := make([]models.InviteTarget, 0, len(identifiers))
	for rows.Next() {
		var target models.InviteTarget
		var user models.User
		var id *uuid.UUID
		var username *string
		if err := rows.Scan(&target.Identifier, &id, &username, &user.Email, &user.FirstName, &user.LastName,
			&target.Ambiguous, &target.DirectActive, &target.DirectStatus, &target.ActiveAccess); err != nil {
			return nil, queryErr("FindInviteTargets", err)
		}
		if id != nil {
			user.ID, user.Username = *id, *username
			target.User = &user
		}
		out = append(out, target)
	}
	if err := rows.Err(); err != nil {
		return nil, queryErr("FindInviteTargets", err)
	}
	return out, nil
}

func (s *postgres) FindOrgMembers(ctx context.Context, orgID uuid.UUID, ids []uuid.UUID) ([]*access.Membership, error) {
	return accessstore.NewMembershipsPostgres(s.conn).FindByIDs(ctx, access.OrgScope(orgID), ids, access.ActorUser, pgtx.Primary)
}

func (s *postgres) FindProjectMembers(ctx context.Context, scope access.Scope, ids []uuid.UUID) ([]*access.Membership, error) {
	actors := make([]access.Actor, 0, len(ids))
	for _, id := range ids {
		actors = append(actors, access.Actor{Kind: access.ActorUser, ID: id})
	}
	return accessstore.NewMembershipsPostgres(s.conn).FindByActors(ctx, scope, actors, pgtx.Primary)
}

func (s *postgres) InsertMembership(ctx context.Context, member *access.Membership) error {
	return accessstore.NewMembershipsPostgres(s.conn).Insert(ctx, member)
}

func (s *postgres) InsertLegacyProjectKey(ctx context.Context, projectID string, sender, receiver uuid.UUID, key models.LegacyProjectKey) error {
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO project_keys ("projectId","senderId","receiverId","encryptedKey",nonce)
		SELECT @projectId::text,@sender::uuid,@userId::uuid,@key::text,@nonce::text WHERE NOT EXISTS (`+viaGroupSQL+`)`,
		pgx.NamedArgs{"projectId": projectID, "sender": sender, "userId": receiver, "key": key.EncryptedKey, "nonce": key.Nonce})
	if err != nil {
		return queryErr("InsertLegacyProjectKey", err)
	}
	return nil
}
