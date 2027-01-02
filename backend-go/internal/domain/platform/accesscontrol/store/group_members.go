package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OrgActors names users and identities within some orgs.
type OrgActors struct {
	OrgIDs      []uuid.UUID
	UserIDs     []uuid.UUID
	IdentityIDs []uuid.UUID
}

// GroupMembers stores who is in a group. Pending members are included in every read.
type GroupMembers interface {
	FindMembers(ctx context.Context, groupID uuid.UUID, actors []models.Actor, from pgtx.ReadFrom) ([]models.GroupMember, error)
	ListUserIDs(ctx context.Context, groupID uuid.UUID, from pgtx.ReadFrom) ([]uuid.UUID, error)
	// ListUserIDsByGroupIDs has no key for a group without users.
	ListUserIDsByGroupIDs(ctx context.Context, groupIDs []uuid.UUID, from pgtx.ReadFrom) (map[uuid.UUID][]uuid.UUID, error)
	FindGroupIDsOfUser(ctx context.Context, userID uuid.UUID, groupIDs []uuid.UUID, from pgtx.ReadFrom) (map[uuid.UUID]bool, error)
	// FindGroupOrgIDs returns the org that owns the group and every org it is linked into.
	FindGroupOrgIDs(ctx context.Context, groupID uuid.UUID, from pgtx.ReadFrom) ([]uuid.UUID, error)
	Insert(ctx context.Context, members []models.GroupMember) error
	// RemoveMembers deletes the actors' rows and returns what it deleted.
	RemoveMembers(ctx context.Context, groupID uuid.UUID, actors []models.Actor) ([]models.GroupMember, error)
	RemoveFromGroupsOwnedByOrgs(ctx context.Context, actors OrgActors) error
}

type groupMembersPostgres struct {
	conn pgtx.Conn
}

func NewGroupMembersPostgres(conn pgtx.Conn) GroupMembers { return &groupMembersPostgres{conn: conn} }

// Only user rows carry isPending; an identity is never pending.
var groupMemberKinds = []struct {
	kind         models.ActorKind
	table        string
	actorColumn  string
	pendingValue string
}{
	{models.ActorUser, "user_group_membership", `"userId"`, `"isPending"`},
	{models.ActorIdentity, "identity_group_membership", `"identityId"`, `false`},
}

func actorIDsOfKind(actors []models.Actor, kind models.ActorKind) []uuid.UUID {
	seen := map[uuid.UUID]bool{}
	var ids []uuid.UUID
	for _, actor := range actors {
		if actor.Kind == kind && !seen[actor.ID] {
			seen[actor.ID] = true
			ids = append(ids, actor.ID)
		}
	}
	return ids
}

func scanGroupMembers(rows pgx.Rows, kind models.ActorKind) ([]models.GroupMember, error) {
	defer rows.Close()
	var members []models.GroupMember
	for rows.Next() {
		member := models.GroupMember{Actor: models.Actor{Kind: kind}}
		if err := rows.Scan(&member.ID, &member.GroupID, &member.Actor.ID, &member.IsPending); err != nil {
			return nil, err
		}
		members = append(members, member)
	}
	return members, rows.Err()
}

func (s *groupMembersPostgres) FindMembers(ctx context.Context, groupID uuid.UUID, actors []models.Actor, from pgtx.ReadFrom) ([]models.GroupMember, error) {
	var members []models.GroupMember
	for _, k := range groupMemberKinds {
		ids := actorIDsOfKind(actors, k.kind)
		if len(ids) == 0 {
			continue
		}
		rows, err := s.conn.Reader(from).Query(ctx,
			`SELECT id, "groupId", `+k.actorColumn+`, `+k.pendingValue+` FROM `+k.table+` WHERE "groupId" = @groupId AND `+k.actorColumn+` = ANY(@ids)`,
			pgx.NamedArgs{"groupId": groupID, "ids": ids})
		if err != nil {
			return nil, errutil.DatabaseErr("Find group members").WithErr(err)
		}
		found, err := scanGroupMembers(rows, k.kind)
		if err != nil {
			return nil, errutil.DatabaseErr("Find group members").WithErr(err)
		}
		members = append(members, found...)
	}
	return members, nil
}

func (s *groupMembersPostgres) ListUserIDs(ctx context.Context, groupID uuid.UUID, from pgtx.ReadFrom) ([]uuid.UUID, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT "userId" FROM user_group_membership WHERE "groupId" = @groupId`, pgx.NamedArgs{"groupId": groupID})
	if err != nil {
		return nil, errutil.DatabaseErr("List group user ids").WithErr(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("List group user ids").WithErr(err)
	}
	return ids, nil
}

func (s *groupMembersPostgres) ListUserIDsByGroupIDs(ctx context.Context, groupIDs []uuid.UUID, from pgtx.ReadFrom) (map[uuid.UUID][]uuid.UUID, error) {
	byGroup := map[uuid.UUID][]uuid.UUID{}
	if len(groupIDs) == 0 {
		return byGroup, nil
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT "groupId", "userId" FROM user_group_membership WHERE "groupId" = ANY(@groupIds)`,
		pgx.NamedArgs{"groupIds": groupIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("List group user ids by group ids").WithErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		var groupID, userID uuid.UUID
		if err := rows.Scan(&groupID, &userID); err != nil {
			return nil, errutil.DatabaseErr("List group user ids by group ids").WithErr(err)
		}
		byGroup[groupID] = append(byGroup[groupID], userID)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("List group user ids by group ids").WithErr(err)
	}
	return byGroup, nil
}

func (s *groupMembersPostgres) FindGroupIDsOfUser(ctx context.Context, userID uuid.UUID, groupIDs []uuid.UUID, from pgtx.ReadFrom) (map[uuid.UUID]bool, error) {
	found := map[uuid.UUID]bool{}
	if len(groupIDs) == 0 {
		return found, nil
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT "groupId" FROM user_group_membership WHERE "userId" = @userId AND "groupId" = ANY(@groupIds)`,
		pgx.NamedArgs{"userId": userID, "groupIds": groupIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Find group ids of user").WithErr(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Find group ids of user").WithErr(err)
	}
	for _, id := range ids {
		found[id] = true
	}
	return found, nil
}

func (s *groupMembersPostgres) FindGroupOrgIDs(ctx context.Context, groupID uuid.UUID, from pgtx.ReadFrom) ([]uuid.UUID, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `
		SELECT "orgId" FROM groups WHERE id = @groupId
		UNION
		SELECT "scopeOrgId" FROM memberships WHERE "actorGroupId" = @groupId AND scope = 'organization'`,
		pgx.NamedArgs{"groupId": groupID})
	if err != nil {
		return nil, errutil.DatabaseErr("Find group org ids").WithErr(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Find group org ids").WithErr(err)
	}
	return ids, nil
}

func (s *groupMembersPostgres) Insert(ctx context.Context, members []models.GroupMember) error {
	for _, k := range groupMemberKinds {
		var ids, groupIDs, actorIDs []uuid.UUID
		var pending []bool
		for _, member := range members {
			if member.Actor.Kind == k.kind {
				ids = append(ids, member.ID)
				groupIDs = append(groupIDs, member.GroupID)
				actorIDs = append(actorIDs, member.Actor.ID)
				pending = append(pending, member.IsPending)
			}
		}
		if len(ids) == 0 {
			continue
		}
		sql := `INSERT INTO identity_group_membership (id, "groupId", "identityId")
			SELECT * FROM unnest(@ids::uuid[], @groupIds::uuid[], @actorIds::uuid[])`
		if k.kind == models.ActorUser {
			sql = `INSERT INTO user_group_membership (id, "groupId", "userId", "isPending")
				SELECT * FROM unnest(@ids::uuid[], @groupIds::uuid[], @actorIds::uuid[], @pending::boolean[])`
		}
		if _, err := s.conn.Writer().Exec(ctx, sql, pgx.NamedArgs{"ids": ids, "groupIds": groupIDs, "actorIds": actorIDs, "pending": pending}); err != nil {
			return errutil.DatabaseErr("Insert group members").WithErr(err)
		}
	}
	return nil
}

func (s *groupMembersPostgres) RemoveMembers(ctx context.Context, groupID uuid.UUID, actors []models.Actor) ([]models.GroupMember, error) {
	// A grant that checks the member still reaches a project locks the group's project memberships, so it
	// waits for this removal and then sees it. Locked in id order, as that check does, before the member rows.
	if _, err := s.conn.Writer().Exec(ctx, `SELECT id FROM memberships WHERE scope = 'project' AND "actorGroupId" = @groupId ORDER BY id FOR UPDATE`,
		pgx.NamedArgs{"groupId": groupID}); err != nil {
		return nil, errutil.DatabaseErr("Remove group members").WithErr(err)
	}
	var removed []models.GroupMember
	for _, k := range groupMemberKinds {
		ids := actorIDsOfKind(actors, k.kind)
		if len(ids) == 0 {
			continue
		}
		rows, err := s.conn.Writer().Query(ctx,
			`DELETE FROM `+k.table+` WHERE "groupId" = @groupId AND `+k.actorColumn+` = ANY(@ids) RETURNING id, "groupId", `+k.actorColumn+`, `+k.pendingValue,
			pgx.NamedArgs{"groupId": groupID, "ids": ids})
		if err != nil {
			return nil, errutil.DatabaseErr("Remove group members").WithErr(err)
		}
		deleted, err := scanGroupMembers(rows, k.kind)
		if err != nil {
			return nil, errutil.DatabaseErr("Remove group members").WithErr(err)
		}
		removed = append(removed, deleted...)
	}
	return removed, nil
}

func (s *groupMembersPostgres) RemoveFromGroupsOwnedByOrgs(ctx context.Context, actors OrgActors) error {
	if len(actors.OrgIDs) == 0 {
		return nil
	}
	for _, k := range groupMemberKinds {
		ids := actors.UserIDs
		if k.kind == models.ActorIdentity {
			ids = actors.IdentityIDs
		}
		if len(ids) == 0 {
			continue
		}
		_, err := s.conn.Writer().Exec(ctx,
			`DELETE FROM `+k.table+` WHERE `+k.actorColumn+` = ANY(@ids) AND "groupId" IN (SELECT id FROM groups WHERE "orgId" = ANY(@orgIds))`,
			pgx.NamedArgs{"ids": ids, "orgIds": actors.OrgIDs})
		if err != nil {
			return errutil.DatabaseErr("Remove actors from groups owned by orgs").WithErr(err)
		}
	}
	return nil
}
