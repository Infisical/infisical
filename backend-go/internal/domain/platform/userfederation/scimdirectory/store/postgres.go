package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to read the SCIM directory").WithErrf("scimdirectory.%s: %w", op, err)
}

const aliasJoin = "scim_user_alias"

type memberRow struct {
	ID          uuid.UUID `db:"id"`
	ActorUserID uuid.UUID `db:"actorUserId"`
	IsActive    bool      `db:"isActive"`
	CreatedAt   time.Time `db:"createdAt"`
	UpdatedAt   time.Time `db:"updatedAt"`
	Email       *string   `db:"email"`
	Username    string    `db:"username"`
	FirstName   *string   `db:"firstName"`
	LastName    *string   `db:"lastName"`
	ExternalID  *string   `db:"externalId"`
}

func memberColumn(attrPath string) string {
	switch attrPath {
	case "id":
		return "memberships.id"
	case "active":
		return "memberships.isActive"
	case "name.givenName":
		return "users.firstName"
	case "name.familyName":
		return "users.lastName"
	case "email.value":
		return "users.email"
	default:
		return ""
	}
}

// memberFrom renders FROM and WHERE for an org's members. Any of the user's aliases of the org's
// SSO type may match userName, not only the one shown.
func memberFrom(args *sqlfilter.Args, q MemberQuery, membershipID *uuid.UUID) (string, error) {
	orgID, aliasType := args.Bind(q.OrgID), args.Bind(string(q.AliasType))
	sql := fmt.Sprintf(`
		FROM memberships
		JOIN users ON users.id = memberships."actorUserId"
		JOIN organizations ON organizations.id = memberships."scopeOrgId"
		LEFT JOIN user_aliases AS %[3]s ON %[3]s."userId" = memberships."actorUserId"
			AND %[3]s."orgId" = %[1]s AND %[3]s."aliasType" = %[2]s
		WHERE memberships."scopeOrgId" = %[1]s AND memberships.scope = 'organization'
			AND memberships."actorUserId" IS NOT NULL
			AND organizations."rootOrgId" IS NULL AND users."isGhost" = false`, orgID, aliasType, aliasJoin)
	if membershipID != nil {
		sql += " AND memberships.id = " + args.Bind(*membershipID)
	}
	if q.Filter == "" {
		return sql, nil
	}
	condition, err := sqlfilter.Scim(args, q.Filter, func(attrPath string) sqlfilter.ScimAttribute {
		if attrPath != "userName" {
			return sqlfilter.ScimAttribute{Column: memberColumn(attrPath)}
		}
		return sqlfilter.ScimAttribute{Condition: func(args *sqlfilter.Args, op string, value any) (string, error) {
			exists := "EXISTS"
			if op == "ne" {
				exists, op = "NOT EXISTS", "eq"
			}
			comparison, err := sqlfilter.ScimComparison(args, "user_aliases.externalId", op, value)
			if err != nil {
				return "", err
			}
			if comparison != "" {
				comparison = " AND " + comparison
			}
			return fmt.Sprintf(`%s (SELECT 1 FROM user_aliases WHERE user_aliases."userId" = memberships."actorUserId"
				AND user_aliases."orgId" = %s AND user_aliases."aliasType" = %s%s)`, exists, orgID, aliasType, comparison), nil
		}}
	})
	if err != nil {
		return "", err
	}
	if condition != "" {
		sql += " AND (" + condition + ")"
	}
	return sql, nil
}

func (s *postgres) members(ctx context.Context, op string, q MemberQuery, membershipID *uuid.UUID, page Page) ([]*models.Member, error) {
	args := sqlfilter.NewArgs(nil)
	from, err := memberFrom(args, q, membershipID)
	if err != nil {
		return nil, dbErr(op, err)
	}
	aliasOrder := ""
	if q.Filter != "" {
		shown, err := sqlfilter.Scim(args, q.Filter, func(attrPath string) sqlfilter.ScimAttribute {
			if attrPath == "userName" {
				return sqlfilter.ScimAttribute{Column: aliasJoin + ".externalId"}
			}
			return sqlfilter.ScimAttribute{Column: memberColumn(attrPath)}
		})
		if err != nil {
			return nil, dbErr(op, err)
		}
		if shown != "" {
			aliasOrder = "CASE WHEN " + shown + " THEN 0 ELSE 1 END, "
		}
	}
	sql := fmt.Sprintf(`
		SELECT * FROM (
			SELECT DISTINCT ON (memberships.id) memberships.id, memberships."actorUserId", memberships."isActive",
				memberships."createdAt", memberships."updatedAt", users.email, users.username,
				users."firstName", users."lastName", %[2]s."externalId"
			%[1]s
			ORDER BY memberships.id, %[3]s%[2]s."createdAt" DESC NULLS LAST
		) AS scim_membership ORDER BY id`, from, aliasJoin, aliasOrder)
	if page.Limit > 0 {
		sql += " LIMIT " + args.Bind(page.Limit)
	}
	if page.Offset > 0 {
		sql += " OFFSET " + args.Bind(page.Offset)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args.Named())
	if err != nil {
		return nil, dbErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[memberRow])
	if err != nil {
		return nil, dbErr(op, err)
	}
	members := make([]*models.Member, len(found))
	for i, r := range found {
		members[i] = &models.Member{
			MembershipID: r.ID, UserID: r.ActorUserID, ExternalID: r.ExternalID, Username: r.Username, Email: r.Email,
			FirstName: r.FirstName, LastName: r.LastName, IsActive: r.IsActive, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		}
	}
	return members, nil
}

func (s *postgres) ListMembers(ctx context.Context, q MemberQuery, page Page) ([]*models.Member, error) {
	return s.members(ctx, "ListMembers", q, nil, page)
}

func (s *postgres) FindMember(ctx context.Context, orgID uuid.UUID, aliasType models.AliasType, membershipID uuid.UUID) (*models.Member, error) {
	found, err := s.members(ctx, "FindMember", MemberQuery{OrgID: orgID, AliasType: aliasType}, &membershipID, Page{})
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (s *postgres) CountMembers(ctx context.Context, q MemberQuery) (int, error) {
	args := sqlfilter.NewArgs(nil)
	from, err := memberFrom(args, q, nil)
	if err != nil {
		return 0, dbErr("CountMembers", err)
	}
	var count int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, "SELECT count(DISTINCT memberships.id)"+from, args.Named()).Scan(&count); err != nil {
		return 0, dbErr("CountMembers", err)
	}
	return count, nil
}

type groupRow struct {
	ID        uuid.UUID `db:"id"`
	Name      string    `db:"name"`
	CreatedAt time.Time `db:"createdAt"`
	UpdatedAt time.Time `db:"updatedAt"`
}

func ownedGroups(q GroupQuery) (string, pgx.NamedArgs) {
	where, args := `FROM groups WHERE "orgId" = @orgId`, pgx.NamedArgs{"orgId": q.OrgID}
	if q.Name != nil {
		where += ` AND name = @name`
		args["name"] = *q.Name
	}
	if q.ID != nil {
		where += ` AND id = @id`
		args["id"] = *q.ID
	}
	return where, args
}

func (s *postgres) ListGroups(ctx context.Context, q GroupQuery, page Page) ([]*models.Group, error) {
	where, args := ownedGroups(q)
	sql := `SELECT id, name, "createdAt", "updatedAt" ` + where + ` ORDER BY id`
	if page.Limit > 0 {
		sql += " LIMIT @limit"
		args["limit"] = page.Limit
	}
	if page.Offset > 0 {
		sql += " OFFSET @offset"
		args["offset"] = page.Offset
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, dbErr("ListGroups", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[groupRow])
	if err != nil {
		return nil, dbErr("ListGroups", err)
	}
	groups := make([]*models.Group, len(found))
	for i, r := range found {
		group := models.Group(r)
		groups[i] = &group
	}
	return groups, nil
}

func (s *postgres) CountGroups(ctx context.Context, q GroupQuery) (int, error) {
	where, args := ownedGroups(q)
	var count int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, "SELECT count(*) "+where, args).Scan(&count); err != nil {
		return 0, dbErr("CountGroups", err)
	}
	return count, nil
}

func (s *postgres) FindGroup(ctx context.Context, orgID, groupID uuid.UUID) (*models.Group, error) {
	found, err := s.ListGroups(ctx, GroupQuery{OrgID: orgID, ID: &groupID}, Page{Limit: 1})
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (s *postgres) groupMembers(ctx context.Context, op, sql string, orgID, groupID uuid.UUID) ([]models.GroupMember, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, pgx.NamedArgs{"orgId": orgID, "groupId": groupID})
	if err != nil {
		return nil, dbErr(op, err)
	}
	members, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.GroupMember, error) {
		var member models.GroupMember
		err := row.Scan(&member.MembershipID, &member.FirstName, &member.LastName)
		return member, err
	})
	if err != nil {
		return nil, dbErr(op, err)
	}
	return members, nil
}

func (s *postgres) ListGroupMembersInOrg(ctx context.Context, orgID, groupID uuid.UUID) ([]models.GroupMember, error) {
	return s.groupMembers(ctx, "ListGroupMembersInOrg", `
		SELECT memberships.id, users."firstName", users."lastName"
		FROM user_group_membership
		JOIN groups ON user_group_membership."groupId" = groups.id
		JOIN memberships ON user_group_membership."userId" = memberships."actorUserId"
		JOIN users ON user_group_membership."userId" = users.id
		WHERE user_group_membership."groupId" = @groupId
			AND memberships.scope = 'organization' AND memberships."scopeOrgId" = @orgId
			AND user_group_membership."groupId" IN (
				SELECT linked."actorGroupId" FROM memberships AS linked
				WHERE linked.scope = 'organization' AND linked."scopeOrgId" = @orgId AND linked."actorGroupId" IS NOT NULL)`,
		orgID, groupID)
}

func (s *postgres) ListGroupOrgMemberships(ctx context.Context, orgID, groupID uuid.UUID) ([]models.GroupMember, error) {
	return s.groupMembers(ctx, "ListGroupOrgMemberships", `
		SELECT memberships.id, users."firstName", users."lastName"
		FROM memberships
		JOIN users ON users.id = memberships."actorUserId"
		WHERE memberships.scope = 'organization' AND memberships."scopeOrgId" = @orgId
			AND memberships."actorUserId" IS NOT NULL AND users."isGhost" = false
			AND EXISTS (SELECT 1 FROM user_group_membership
				WHERE user_group_membership."groupId" = @groupId AND user_group_membership."userId" = memberships."actorUserId")`,
		orgID, groupID)
}
