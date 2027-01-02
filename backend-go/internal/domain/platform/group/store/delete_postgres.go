package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (s *postgres) ListOrgLinks(ctx context.Context, groupID, ownerOrgID uuid.UUID) ([]string, error) {
	// Read on the primary because a linked group must not be deleted.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT o.name FROM memberships m JOIN organizations o ON o.id = m."scopeOrgId"
		WHERE m."actorGroupId" = @groupId AND m.scope = 'organization' AND o.id <> @orgId
		ORDER BY o.name, o.id`, pgx.NamedArgs{"groupId": groupID, "orgId": ownerOrgID})
	if err != nil {
		return nil, listErr("ListOrgLinks", err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, listErr("ListOrgLinks", err)
	}
	return names, nil
}

func (s *postgres) ListGroupActors(ctx context.Context, groupID uuid.UUID) ([]models.GroupActor, error) {
	// A removal event snapshots actors before the membership rows are deleted.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT "userId" AS id, false AS identity FROM user_group_membership WHERE "groupId" = @groupId
		UNION ALL
		SELECT "identityId" AS id, true AS identity FROM identity_group_membership WHERE "groupId" = @groupId
		ORDER BY identity, id`, pgx.NamedArgs{"groupId": groupID})
	if err != nil {
		return nil, listErr("ListGroupActors", err)
	}
	actors, err := pgx.CollectRows(rows, pgx.RowToStructByPos[models.GroupActor])
	if err != nil {
		return nil, listErr("ListGroupActors", err)
	}
	return actors, nil
}

func (s *postgres) DeleteOwnedGroup(ctx context.Context, groupID, orgID uuid.UUID) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM groups WHERE id = @groupId AND "orgId" = @orgId`,
		pgx.NamedArgs{"groupId": groupID, "orgId": orgID})
	if err != nil {
		return false, listErr("DeleteOwnedGroup", err)
	}
	return tag.RowsAffected() != 0, nil
}

func (s *postgres) DeleteOrgGroupMemberships(ctx context.Context, groupID, orgID uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM memberships WHERE "actorGroupId" = @groupId AND "scopeOrgId" = @orgId`,
		pgx.NamedArgs{"groupId": groupID, "orgId": orgID})
	if err != nil {
		return listErr("DeleteOrgGroupMemberships", err)
	}
	return nil
}

func (s *postgres) FilterIdentitiesWithoutOrgAccess(ctx context.Context, orgID uuid.UUID, identityIDs []uuid.UUID) ([]uuid.UUID, error) {
	if len(identityIDs) == 0 {
		return nil, nil
	}
	// Revocation must use the remaining access paths after unlinking.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT i.id FROM unnest(@ids::uuid[]) AS i(id)
		WHERE NOT EXISTS (
			SELECT 1 FROM memberships m
			LEFT JOIN identity_group_membership gm ON gm."groupId" = m."actorGroupId" AND gm."identityId" = i.id
			WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId
			  AND (m."actorIdentityId" = i.id OR gm.id IS NOT NULL)
		) ORDER BY i.id`, pgx.NamedArgs{"ids": identityIDs, "orgId": orgID})
	if err != nil {
		return nil, listErr("FilterIdentitiesWithoutOrgAccess", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, listErr("FilterIdentitiesWithoutOrgAccess", err)
	}
	return ids, nil
}
