package store

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type grantsPostgres struct {
	conn pgtx.Conn
}

func NewGrantsPostgres(conn pgtx.Conn) Grants { return &grantsPostgres{conn: conn} }

// actorColumns names where an actor kind is stored. Groups hold memberships but not privileges, and
// nothing is looked up "through the groups of a group".
type actorColumns struct {
	membership    string
	privilege     string
	groupTable    string
	groupMemberOf string
}

func columnsFor(actor models.Actor) (actorColumns, error) {
	switch actor.Kind {
	case models.ActorUser:
		return actorColumns{`"actorUserId"`, `"actorUserId"`, "user_group_membership", `"userId"`}, nil
	case models.ActorIdentity:
		return actorColumns{`"actorIdentityId"`, `"actorIdentityId"`, "identity_group_membership", `"identityId"`}, nil
	}
	return actorColumns{}, fmt.Errorf("actor kind %q cannot hold grants of its own", actor.Kind)
}

// actorMembershipIDs selects the IDs of the actor's memberships at the given org-or-project scopes.
// It is one UNION ALL branch per scope and kind: "actor = ? OR group IN (...)" keeps Postgres off the
// partial indexes and scans every membership. The group branch states IS NOT NULL for the same reason.
func actorMembershipIDs(cols actorColumns, scopes ...models.ScopeKind) string {
	sql := ""
	for _, scope := range scopes {
		inScope := fmt.Sprintf(`SELECT id FROM memberships WHERE "scopeOrgId" = @orgId AND scope = '%s'`, scope)
		if scope != models.ScopeOrganization {
			inScope += ` AND "scopeProjectId" = @projectId`
		}
		if sql != "" {
			sql += " UNION ALL "
		}
		sql += inScope + ` AND ` + cols.membership + ` = @actorId UNION ALL ` + inScope +
			` AND "actorGroupId" IS NOT NULL AND "actorGroupId" IN (SELECT g.id FROM groups g JOIN ` + cols.groupTable +
			` gm ON gm."groupId" = g.id WHERE gm.` + cols.groupMemberOf + ` = @actorId)`
	}
	return sql
}

type membershipRoleRow struct {
	MembershipID          uuid.UUID  `db:"membershipId"`
	Scope                 string     `db:"scope"`
	ScopeOrgID            uuid.UUID  `db:"scopeOrgId"`
	ScopeProjectID        *string    `db:"scopeProjectId"`
	ScopeResourceType     *string    `db:"scopeResourceType"`
	ScopeResourceID       *string    `db:"scopeResourceId"`
	ActorUserID           *uuid.UUID `db:"actorUserId"`
	ActorIdentityID       *uuid.UUID `db:"actorIdentityId"`
	ActorGroupID          *uuid.UUID `db:"actorGroupId"`
	IsActive              bool       `db:"isActive"`
	Status                *string    `db:"status"`
	RoleID                uuid.UUID  `db:"roleId"`
	Role                  string     `db:"role"`
	CustomRoleID          *uuid.UUID `db:"customRoleId"`
	IsTemporary           bool       `db:"isTemporary"`
	TemporaryMode         *string    `db:"temporaryMode"`
	TemporaryRange        *string    `db:"temporaryRange"`
	TemporaryStart        *time.Time `db:"temporaryAccessStartTime"`
	TemporaryEnd          *time.Time `db:"temporaryAccessEndTime"`
	RoleCreatedAt         time.Time  `db:"roleCreatedAt"`
	RoleUpdatedAt         time.Time  `db:"roleUpdatedAt"`
	CustomRoleSlug        *string    `db:"customRoleSlug"`
	CustomRoleName        *string    `db:"customRoleName"`
	CustomRolePermissions []byte     `db:"customRolePermissions"`
}

const membershipRoleSelect = `
	SELECT m.id AS "membershipId", m.scope, m."scopeOrgId", m."scopeProjectId", m."scopeResourceType", m."scopeResourceId",
		m."actorUserId", m."actorIdentityId", m."actorGroupId", m."isActive", m.status,
		mr.id AS "roleId", mr.role, mr."customRoleId", mr."isTemporary", mr."temporaryMode", mr."temporaryRange",
		mr."temporaryAccessStartTime", mr."temporaryAccessEndTime", mr."createdAt" AS "roleCreatedAt", mr."updatedAt" AS "roleUpdatedAt",
		r.slug AS "customRoleSlug", r.name AS "customRoleName", r.permissions AS "customRolePermissions"
	FROM memberships m
	JOIN membership_roles mr ON mr."membershipId" = m.id
	LEFT JOIN roles r ON r.id = mr."customRoleId"`

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (r *membershipRoleRow) membership() models.HeldMembershipRecord {
	actor := models.Actor{}
	switch {
	case r.ActorUserID != nil:
		actor = models.Actor{Kind: models.ActorUser, ID: *r.ActorUserID}
	case r.ActorIdentityID != nil:
		actor = models.Actor{Kind: models.ActorIdentity, ID: *r.ActorIdentityID}
	case r.ActorGroupID != nil:
		actor = models.Actor{Kind: models.ActorGroup, ID: *r.ActorGroupID}
	}
	return models.HeldMembershipRecord{
		ID: r.MembershipID,
		Scope: models.Scope{
			Kind: models.ScopeKind(r.Scope), OrgID: r.ScopeOrgID, ProjectID: deref(r.ScopeProjectID),
			ResourceType: deref(r.ScopeResourceType), ResourceID: deref(r.ScopeResourceID),
		},
		Actor: actor, IsActive: r.IsActive, Status: deref(r.Status),
	}
}

func (r *membershipRoleRow) role() models.RoleAssignmentRecord {
	return models.RoleAssignmentRecord{
		ID: r.RoleID, Role: r.Role, CustomRoleID: r.CustomRoleID,
		CustomRoleSlug: deref(r.CustomRoleSlug), CustomRoleName: deref(r.CustomRoleName), CustomRolePermissions: r.CustomRolePermissions,
		IsTemporary: r.IsTemporary, TemporaryMode: deref(r.TemporaryMode), TemporaryRange: deref(r.TemporaryRange),
		TemporaryAccessStartTime: r.TemporaryStart, TemporaryAccessEndTime: r.TemporaryEnd,
		CreatedAt: r.RoleCreatedAt, UpdatedAt: r.RoleUpdatedAt,
	}
}

func grantsErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to load actor grants").WithErrf("accesscontrol.%s: %w", op, err)
}

func (s *grantsPostgres) FindActorGrants(ctx context.Context, actor models.Actor, scope models.Scope) (models.ActorGrants, error) {
	cols, err := columnsFor(actor)
	if err != nil {
		return models.ActorGrants{}, grantsErr("FindActorGrants", err)
	}
	db := s.conn.Reader(pgtx.Replica)

	memberships, err := findMemberships(ctx, db, cols, actor, scope)
	if err != nil {
		return models.ActorGrants{}, grantsErr("FindActorGrants", err)
	}
	if len(memberships) == 0 {
		return models.ActorGrants{}, nil
	}
	if scope.Kind == models.ScopeResource {
		return models.RestoreActorGrants(memberships, nil, nil, ""), nil
	}

	privileges, err := findPrivileges(ctx, db, cols, actor, scope)
	if err != nil {
		return models.ActorGrants{}, grantsErr("FindActorGrants", err)
	}
	attributes, actorName, err := findAttributes(ctx, db, actor, scope.OrgID)
	if err != nil {
		return models.ActorGrants{}, grantsErr("FindActorGrants", err)
	}
	return models.RestoreActorGrants(memberships, privileges, attributes, actorName), nil
}

func findMemberships(ctx context.Context, db pg.Querier, cols actorColumns, actor models.Actor, scope models.Scope) ([]models.HeldMembership, error) {
	args := pgx.NamedArgs{"orgId": scope.OrgID, "projectId": scope.ProjectID, "actorId": actor.ID}
	var where string
	if scope.Kind == models.ScopeResource {
		args["resourceType"], args["resourceId"] = scope.ResourceType, scope.ResourceID
		where = `m."scopeOrgId" = @orgId AND m.scope = 'resource' AND (m.` + cols.membership + ` = @actorId OR m."actorGroupId" IN (SELECT "groupId" FROM ` +
			cols.groupTable + ` WHERE ` + cols.groupMemberOf + ` = @actorId)) AND m."scopeProjectId" = @projectId
			AND m."scopeResourceType" = @resourceType AND m."scopeResourceId" = @resourceId AND m."isActive"`
	} else {
		where = `m.id IN (` + actorMembershipIDs(cols, scope.Kind) + `)`
	}

	rows, err := db.Query(ctx, membershipRoleSelect+` WHERE `+where+` ORDER BY m.id, mr.id`, args)
	if err != nil {
		return nil, err
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[membershipRoleRow])
	if err != nil {
		return nil, err
	}

	var records []models.HeldMembershipRecord
	for i := range found {
		if len(records) == 0 || records[len(records)-1].ID != found[i].MembershipID {
			records = append(records, found[i].membership())
		}
		last := &records[len(records)-1]
		last.Roles = append(last.Roles, found[i].role())
	}
	memberships := make([]models.HeldMembership, len(records))
	for i, record := range records {
		memberships[i] = models.RestoreHeldMembership(record)
	}
	return memberships, nil
}

type privilegeRow struct {
	ID          uuid.UUID  `db:"id"`
	Name        string     `db:"name"`
	Permissions []byte     `db:"permissions"`
	IsTemporary bool       `db:"isTemporary"`
	EndTime     *time.Time `db:"temporaryAccessEndTime"`
}

func findPrivileges(ctx context.Context, db pg.Querier, cols actorColumns, actor models.Actor, scope models.Scope) ([]models.HeldPrivilege, error) {
	scopeFilter := `"projectId" = @projectId`
	if scope.Kind == models.ScopeOrganization {
		scopeFilter = `"orgId" = @orgId`
	}
	rows, err := db.Query(ctx, `
		SELECT id, name, permissions, "isTemporary", "temporaryAccessEndTime" FROM additional_privileges
		WHERE `+cols.privilege+` = @actorId AND "folderId" IS NULL AND `+scopeFilter+` ORDER BY id`,
		pgx.NamedArgs{"actorId": actor.ID, "orgId": scope.OrgID, "projectId": scope.ProjectID})
	if err != nil {
		return nil, err
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[privilegeRow])
	if err != nil {
		return nil, err
	}
	privileges := make([]models.HeldPrivilege, len(found))
	for i, row := range found {
		privileges[i] = models.RestoreHeldPrivilege(models.HeldPrivilegeRecord{
			ID: row.ID, Name: row.Name, Permissions: row.Permissions, IsTemporary: row.IsTemporary, TemporaryAccessEndTime: row.EndTime,
		})
	}
	return privileges, nil
}

// attributeQuery selects the actor's attributes. A user's are per org. An identity belongs to one org,
// so its rows start from the identity and bring its name back whether or not it has attributes.
func attributeQuery(actor models.Actor, columns string) string {
	if actor.Kind == models.ActorUser {
		return `SELECT ` + columns + `, NULL::text AS "actorName" FROM identity_metadata im
			WHERE im."userId" = @actorId AND im."orgId" = @orgId ORDER BY im.id`
	}
	return `SELECT ` + columns + `, i.name AS "actorName" FROM identities i
		LEFT JOIN identity_metadata im ON im."identityId" = i.id WHERE i.id = @actorId ORDER BY im.id`
}

func findAttributes(ctx context.Context, db pg.Querier, actor models.Actor, orgID uuid.UUID) ([]models.Attribute, string, error) {
	rows, err := db.Query(ctx, attributeQuery(actor, `im.id, im.key, im.value`), pgx.NamedArgs{"actorId": actor.ID, "orgId": orgID})
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()

	var attributes []models.Attribute
	actorName := ""
	for rows.Next() {
		var id *uuid.UUID
		var key, value, name *string
		if err := rows.Scan(&id, &key, &value, &name); err != nil {
			return nil, "", err
		}
		actorName = deref(name)
		if id != nil {
			attributes = append(attributes, models.Attribute{ID: *id, Key: deref(key), Value: deref(value)})
		}
	}
	return attributes, actorName, rows.Err()
}

// FindGrantsFingerprint hashes the identity and last change of every row a project permission is built
// from. memberships.updatedAt is left out: it changes on every login and would bust the fingerprint.
func (s *grantsPostgres) FindGrantsFingerprint(ctx context.Context, actor models.Actor, orgID uuid.UUID, projectID string) (string, error) {
	cols, err := columnsFor(actor)
	if err != nil {
		return "", grantsErr("FindGrantsFingerprint", err)
	}
	args := pgx.NamedArgs{"actorId": actor.ID, "orgId": orgID, "projectId": projectID}
	queries := []string{
		`SELECT concat_ws('|', m.id, m."isActive", m.status, mr.id, mr."updatedAt", r."updatedAt",
				(mr."isTemporary" AND now() >= mr."temporaryAccessEndTime") IS TRUE)
			FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id LEFT JOIN roles r ON r.id = mr."customRoleId"
			WHERE m.id IN (` + actorMembershipIDs(cols, models.ScopeProject, models.ScopeResource, models.ScopeOrganization) + `)
			ORDER BY m.id, mr.id`,
		`SELECT concat_ws('|', id, "updatedAt", ("isTemporary" AND now() >= "temporaryAccessEndTime") IS TRUE)
			FROM additional_privileges WHERE ` + cols.privilege + ` = @actorId AND "projectId" = @projectId AND "folderId" IS NULL ORDER BY id`,
		`SELECT concat_ws('|', a.id, a."updatedAt", a."actorName") FROM (` + attributeQuery(actor, `im.id, im."updatedAt"`) + `) a`,
	}

	db := s.conn.Reader(pgtx.Replica)
	hash := sha256.New()
	for _, query := range queries {
		rows, err := db.Query(ctx, query, args)
		if err != nil {
			return "", grantsErr("FindGrantsFingerprint", err)
		}
		lines, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return "", grantsErr("FindGrantsFingerprint", err)
		}
		for _, line := range lines {
			hash.Write([]byte(line))
			hash.Write([]byte{'\n'})
		}
		hash.Write([]byte{0})
	}
	return base64.RawURLEncoding.EncodeToString(hash.Sum(nil)), nil
}
