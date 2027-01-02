package server

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	accesscontrolmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	scimmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	scimservice "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
)

// scimGroupWriter writes SCIM groups straight to the tables Access Control owns.
// TODO(port): access-control — go through the group management and group member services once they are wired;
// until then the org-access reconcile lock and the group membership outbox events are not taken or emitted.
type scimGroupWriter struct{ db pg.DB }

type scimOrgMembership struct {
	id        uuid.UUID
	userID    uuid.UUID
	isInvited bool
	accepted  bool
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func (w scimGroupWriter) CreateGroup(ctx context.Context, orgID, _ uuid.UUID, state scimservice.GroupState) (written *scimservice.GroupWrite, err error) {
	err = pgx.BeginFunc(ctx, w.db.Primary(), func(tx pgx.Tx) error {
		taken, err := groupNameTaken(ctx, tx, orgID, state.Name)
		if err != nil || taken {
			return errors.Join(err, boolErr(taken, scimservice.ErrGroupNameTaken))
		}
		group := accesscontrolmodels.NewGroup(orgID, state.Name, "", time.Now()).Record()
		if _, err := tx.Exec(ctx, `INSERT INTO groups (id, "orgId", name, slug) VALUES (@id, @org, @name, @slug)`,
			pgx.NamedArgs{"id": group.ID, "org": orgID, "name": group.Name, "slug": group.Slug}); err != nil {
			if isUniqueViolation(err) {
				return scimservice.ErrGroupNameTaken
			}
			return errutil.DatabaseErr("Failed to create group").WithErr(err)
		}
		if _, err := tx.Exec(ctx, `WITH m AS (INSERT INTO memberships (scope, "actorGroupId", "scopeOrgId") VALUES ('organization', @group, @org) RETURNING id)
			INSERT INTO membership_roles (role, "membershipId") SELECT 'no-access', id FROM m`,
			pgx.NamedArgs{"group": group.ID, "org": orgID}); err != nil {
			return errutil.DatabaseErr("Failed to create group membership").WithErr(err)
		}
		memberships, err := findScimOrgMemberships(ctx, tx, orgID, state.MembershipIDs)
		if err != nil {
			return err
		}
		added, err := addGroupUsers(ctx, tx, group.ID, memberships, nil)
		if err != nil {
			return err
		}
		if err := syncInvitedMemberRoles(ctx, tx, orgID, group.Name, memberships); err != nil {
			return err
		}
		members, err := queryGroupMembers(ctx, tx, `SELECT m.id, u."firstName", u."lastName" FROM memberships m JOIN users u ON u.id = m."actorUserId"
			WHERE m.scope = 'organization' AND m."scopeOrgId" = @org AND m."actorUserId" = ANY(@users) AND u."isGhost" = false ORDER BY m."createdAt"`,
			pgx.NamedArgs{"org": orgID, "users": added})
		if err != nil {
			return err
		}
		written = &scimservice.GroupWrite{Group: scimmodels.Group{ID: group.ID, Name: group.Name, CreatedAt: group.CreatedAt, UpdatedAt: group.UpdatedAt}, Members: members}
		return nil
	})
	return written, err
}

func (w scimGroupWriter) UpdateGroup(ctx context.Context, orgID, _, groupID uuid.UUID, decide func(scimmodels.Group, []scimmodels.GroupMember) (scimservice.GroupState, error)) (written *scimservice.GroupWrite, err error) {
	err = pgx.BeginFunc(ctx, w.db.Primary(), func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(@key)`, pgx.NamedArgs{"key": keystore.PgLockScimGroupUpdate(groupID.String())}); err != nil {
			return errutil.DatabaseErr("Failed to lock group").WithErr(err)
		}
		var group scimmodels.Group
		err := tx.QueryRow(ctx, `SELECT id, name, "createdAt", "updatedAt" FROM groups WHERE id = @id AND "orgId" = @org`,
			pgx.NamedArgs{"id": groupID, "org": orgID}).Scan(&group.ID, &group.Name, &group.CreatedAt, &group.UpdatedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return errutil.DatabaseErr("Failed to load group").WithErr(err)
		}
		current, err := listGroupMembersInOrg(ctx, tx, orgID, groupID)
		if err != nil {
			return err
		}
		state, err := decide(group, current)
		if err != nil {
			return err
		}

		memberships, err := findScimOrgMemberships(ctx, tx, orgID, state.MembershipIDs)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT "userId" FROM user_group_membership WHERE "groupId" = @group`, pgx.NamedArgs{"group": groupID})
		if err != nil {
			return errutil.DatabaseErr("Failed to load group members").WithErr(err)
		}
		currentUserIDs, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		if err != nil {
			return errutil.DatabaseErr("Failed to load group members").WithErr(err)
		}
		if _, err := addGroupUsers(ctx, tx, groupID, memberships, currentUserIDs); err != nil {
			return err
		}
		wanted := make([]uuid.UUID, len(memberships))
		for i, membership := range memberships {
			wanted[i] = membership.userID
		}
		if _, err := tx.Exec(ctx, `DELETE FROM user_group_membership WHERE "groupId" = @group AND NOT ("userId" = ANY(@wanted))`,
			pgx.NamedArgs{"group": groupID, "wanted": wanted}); err != nil {
			return errutil.DatabaseErr("Failed to remove group members").WithErr(err)
		}

		if group.Name != state.Name {
			taken, err := groupNameTaken(ctx, tx, orgID, state.Name)
			if err != nil || taken {
				return errors.Join(err, boolErr(taken, scimservice.ErrGroupNameTaken))
			}
			if _, err := tx.Exec(ctx, `UPDATE groups SET name = @name WHERE id = @id`, pgx.NamedArgs{"id": groupID, "name": state.Name}); err != nil {
				if isUniqueViolation(err) {
					return scimservice.ErrGroupNameTaken
				}
				return errutil.DatabaseErr("Failed to rename group").WithErr(err)
			}
			if _, err := tx.Exec(ctx, `UPDATE external_group_org_role_mappings SET "groupName" = @to WHERE "orgId" = @org AND "groupName" = @from`,
				pgx.NamedArgs{"org": orgID, "from": group.Name, "to": state.Name}); err != nil {
				return errutil.DatabaseErr("Failed to rename group role mapping").WithErr(err)
			}
			group.Name = state.Name
		}
		if err := syncInvitedMemberRoles(ctx, tx, orgID, group.Name, memberships); err != nil {
			return err
		}
		members, err := listGroupMembersInOrg(ctx, tx, orgID, groupID)
		if err != nil {
			return err
		}
		written = &scimservice.GroupWrite{Group: group, Members: members}
		return nil
	})
	return written, err
}

func boolErr(cond bool, err error) error {
	if cond {
		return err
	}
	return nil
}

func groupNameTaken(ctx context.Context, tx pgx.Tx, orgID uuid.UUID, name string) (bool, error) {
	var taken bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM groups WHERE "orgId" = @org AND name = @name)`,
		pgx.NamedArgs{"org": orgID, "name": name}).Scan(&taken)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to check group name").WithErr(err)
	}
	return taken, nil
}

// findScimOrgMemberships reads the org's user memberships among the ids the identity provider sent; other ids are dropped.
func findScimOrgMemberships(ctx context.Context, tx pgx.Tx, orgID uuid.UUID, ids []string) ([]scimOrgMembership, error) {
	var valid []uuid.UUID
	for _, id := range ids {
		if parsed, err := uuid.Parse(id); err == nil {
			valid = append(valid, parsed)
		}
	}
	if len(valid) == 0 {
		return nil, nil
	}
	rows, err := tx.Query(ctx, `SELECT m.id, m."actorUserId", COALESCE(m.status = 'invited', false), COALESCE(u."isAccepted", false)
		FROM memberships m JOIN users u ON u.id = m."actorUserId"
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @org AND m.id = ANY(@ids)`,
		pgx.NamedArgs{"org": orgID, "ids": valid})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load memberships").WithErr(err)
	}
	memberships, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (m scimOrgMembership, err error) {
		err = row.Scan(&m.id, &m.userID, &m.isInvited, &m.accepted)
		return m, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load memberships").WithErr(err)
	}
	return memberships, nil
}

// addGroupUsers adds the memberships' users not already in the group; a user who has not accepted an account yet
// is added pending. It returns the users it added.
func addGroupUsers(ctx context.Context, tx pgx.Tx, groupID uuid.UUID, memberships []scimOrgMembership, current []uuid.UUID) ([]uuid.UUID, error) {
	present := map[uuid.UUID]bool{}
	for _, id := range current {
		present[id] = true
	}
	var added []uuid.UUID
	for _, membership := range memberships {
		if present[membership.userID] {
			continue
		}
		present[membership.userID] = true
		tag, err := tx.Exec(ctx, `INSERT INTO user_group_membership ("userId", "groupId", "isPending")
			SELECT @user, @group, @pending WHERE NOT EXISTS (SELECT 1 FROM user_group_membership WHERE "userId" = @user AND "groupId" = @group)`,
			pgx.NamedArgs{"user": membership.userID, "group": groupID, "pending": !membership.accepted})
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to add group member").WithErr(err)
		}
		if tag.RowsAffected() > 0 {
			added = append(added, membership.userID)
		}
	}
	return added, nil
}

// syncInvitedMemberRoles gives invited members of a group the org maps to a role that role instead of the default.
func syncInvitedMemberRoles(ctx context.Context, tx pgx.Tx, orgID uuid.UUID, groupName string, memberships []scimOrgMembership) error {
	var invited []uuid.UUID
	for _, membership := range memberships {
		if membership.isInvited {
			invited = append(invited, membership.id)
		}
	}
	if len(invited) == 0 {
		return nil
	}
	var role string
	var roleID *uuid.UUID
	err := tx.QueryRow(ctx, `SELECT role, "roleId" FROM external_group_org_role_mappings WHERE "orgId" = @org AND "groupName" = @name LIMIT 1`,
		pgx.NamedArgs{"org": orgID, "name": groupName}).Scan(&role, &roleID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return errutil.DatabaseErr("Failed to load group role mapping").WithErr(err)
	}
	args := pgx.NamedArgs{"ids": invited, "role": role, "roleId": roleID}
	if _, err := tx.Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" = ANY(@ids)`, args); err != nil {
		return errutil.DatabaseErr("Failed to change membership role").WithErr(err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO membership_roles (role, "customRoleId", "membershipId", "isTemporary")
		SELECT @role, @roleId, id, false FROM unnest(@ids::uuid[]) AS id`, args); err != nil {
		return errutil.DatabaseErr("Failed to change membership role").WithErr(err)
	}
	return nil
}

func listGroupMembersInOrg(ctx context.Context, tx pgx.Tx, orgID, groupID uuid.UUID) ([]scimmodels.GroupMember, error) {
	return queryGroupMembers(ctx, tx, `SELECT m.id, u."firstName", u."lastName" FROM user_group_membership ugm
		JOIN memberships m ON m."actorUserId" = ugm."userId" AND m.scope = 'organization' AND m."scopeOrgId" = @org
		JOIN users u ON u.id = ugm."userId"
		WHERE ugm."groupId" = @group ORDER BY ugm."createdAt", m.id`, pgx.NamedArgs{"org": orgID, "group": groupID})
}

func queryGroupMembers(ctx context.Context, tx pgx.Tx, sql string, args pgx.NamedArgs) ([]scimmodels.GroupMember, error) {
	rows, err := tx.Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load group members").WithErr(err)
	}
	members, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (m scimmodels.GroupMember, err error) {
		err = row.Scan(&m.MembershipID, &m.FirstName, &m.LastName)
		return m, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load group members").WithErr(err)
	}
	return members, nil
}

// DeleteGroup deletes the group; its memberships, member rows and grants go with it through the foreign keys.
// TODO(port): access-control — the TS deletion also reaps folder grants, clears agent-vault personal values,
// cleans alert recipients, terminates PAM sessions that lose access and emits the group-removed outbox event.
func (w scimGroupWriter) DeleteGroup(ctx context.Context, orgID, groupID uuid.UUID) (*scimmodels.Group, error) {
	var group scimmodels.Group
	err := w.db.Primary().QueryRow(ctx, `DELETE FROM groups WHERE id = @id AND "orgId" = @org RETURNING id, name, "createdAt", "updatedAt"`,
		pgx.NamedArgs{"id": groupID, "org": orgID}).Scan(&group.ID, &group.Name, &group.CreatedAt, &group.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to delete group").WithErr(err)
	}
	return &group, nil
}
