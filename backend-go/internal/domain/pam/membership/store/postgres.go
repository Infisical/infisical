package store

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const memberColumns = `m.id, m."actorUserId", m."actorGroupId", m."actorIdentityId", m."isActive", m."createdAt", u.email, u.username,
  coalesce((SELECT json_agg(json_build_object('role', r.role, 'isTemporary', r."isTemporary", 'endsAt', r."temporaryAccessEndTime") ORDER BY r."createdAt", r.id)
            FROM membership_roles r WHERE r."membershipId" = m.id), '[]'::json)`

type grantRow struct {
	Role        string     `json:"role"`
	IsTemporary bool       `json:"isTemporary"`
	EndsAt      *time.Time `json:"endsAt"`
}

func scanMember(row pgx.Row) (models.Member, error) {
	var (
		m                        models.Member
		userID, groupID, identID *uuid.UUID
		grants                   []grantRow
	)
	if err := row.Scan(&m.ID, &userID, &groupID, &identID, &m.IsActive, &m.CreatedAt, &m.Email, &m.Username, &grants); err != nil {
		return m, err
	}
	switch {
	case userID != nil:
		m.Subject = models.User(*userID)
	case groupID != nil:
		m.Subject = models.Group(*groupID)
	case identID != nil:
		m.Subject = models.Identity(*identID)
	}
	m.Grants = make([]models.Grant, len(grants))
	for i, g := range grants {
		m.Grants[i] = models.Grant{Role: g.Role, IsTemporary: g.IsTemporary, EndsAt: g.EndsAt}
	}
	return m, nil
}

func (p *postgres) listMembers(ctx context.Context, op, where string, args pgx.NamedArgs) ([]models.Member, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+memberColumns+`
FROM memberships m LEFT JOIN users u ON u.id = m."actorUserId"
WHERE `+where+` ORDER BY m."createdAt", m.id`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("%s", op).WithErr(err)
	}
	defer rows.Close()
	out := []models.Member{}
	for rows.Next() {
		m, err := scanMember(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("%s", op).WithErr(err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("%s", op).WithErr(err)
	}
	return out, nil
}

func (p *postgres) ListProjectMembers(ctx context.Context, projectID string) ([]models.Member, error) {
	return p.listMembers(ctx, "ListPamProductMembers", `m.scope = 'project' AND m."scopeProjectId" = @projectID`,
		pgx.NamedArgs{"projectID": projectID})
}

func (p *postgres) ListResourceMembers(ctx context.Context, projectID string, r models.Resource) ([]models.Member, error) {
	return p.listMembers(ctx, "ListPamResourceMembers", `m.scope = 'resource' AND m."scopeProjectId" = @projectID
  AND m."scopeResourceType" = @type AND m."scopeResourceId" = @id`,
		pgx.NamedArgs{"projectID": projectID, "type": string(r.Type), "id": r.ID.String()})
}

func actorColumn(s models.Subject) string {
	switch s.Kind {
	case models.KindUser:
		return `"actorUserId"`
	case models.KindGroup:
		return `"actorGroupId"`
	default:
		return `"actorIdentityId"`
	}
}

// findOne reads the primary: the lookups guard the writes that follow them.
func (p *postgres) findOne(ctx context.Context, where string, args pgx.NamedArgs) (*models.Membership, error) {
	rows, err := p.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+memberColumns+`
FROM memberships m LEFT JOIN users u ON u.id = m."actorUserId"
WHERE `+where+` ORDER BY m."createdAt", m.id LIMIT 1`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("FindPamMembership").WithErr(err)
	}
	defer rows.Close()
	if !rows.Next() {
		return nil, rows.Err()
	}
	m, err := scanMember(rows)
	if err != nil {
		return nil, errutil.DatabaseErr("FindPamMembership").WithErr(err)
	}
	return &m.Membership, nil
}

func (p *postgres) FindProjectMembership(ctx context.Context, projectID string, s models.Subject) (*models.Membership, error) {
	return p.findOne(ctx, `m.scope = 'project' AND m."scopeProjectId" = @projectID AND m.`+actorColumn(s)+` = @actor`,
		pgx.NamedArgs{"projectID": projectID, "actor": s.ID})
}

func (p *postgres) FindResourceMembership(ctx context.Context, projectID string, r models.Resource, s models.Subject) (*models.Membership, error) {
	return p.findOne(ctx, `m.scope = 'resource' AND m."scopeProjectId" = @projectID AND m."scopeResourceType" = @type
  AND m."scopeResourceId" = @id AND m.`+actorColumn(s)+` = @actor`,
		pgx.NamedArgs{"projectID": projectID, "type": string(r.Type), "id": r.ID.String(), "actor": s.ID})
}

func (p *postgres) Create(ctx context.Context, in NewMembership) (*models.Membership, error) {
	scope, resourceType, resourceID := "project", (*string)(nil), (*string)(nil)
	if in.Resource != nil {
		scope = "resource"
		t, id := string(in.Resource.Type), in.Resource.ID.String()
		resourceType, resourceID = &t, &id
	}
	m := &models.Membership{Subject: in.Subject, IsActive: true}
	err := p.conn.Writer().QueryRow(ctx, `
INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "actorUserId", "actorGroupId", "actorIdentityId", "isActive")
VALUES (@scope, @orgID, @projectID, @resourceType, @resourceID, @userID, @groupID, @identityID, true)
RETURNING id, "createdAt"`, pgx.NamedArgs{
		"scope": scope, "orgID": in.OrgID, "projectID": in.ProjectID, "resourceType": resourceType, "resourceID": resourceID,
		"userID": in.Subject.UserID(), "groupID": in.Subject.GroupID(), "identityID": in.Subject.IdentityID(),
	}).Scan(&m.ID, &m.CreatedAt)
	if err != nil {
		return nil, errutil.DatabaseErr("Create").WithErr(err)
	}
	return m, nil
}

func (p *postgres) AddRole(ctx context.Context, membershipID uuid.UUID, role string, temporary *models.TemporaryGrant) (models.Grant, error) {
	args := pgx.NamedArgs{"membershipID": membershipID, "role": role, "temporary": false,
		"mode": nil, "range": nil, "start": nil, "end": nil}
	if temporary != nil {
		args["temporary"], args["mode"], args["range"] = true, "relative", temporary.Range
		args["start"], args["end"] = temporary.StartsAt, temporary.EndsAt
	}
	g := models.Grant{}
	err := p.conn.Writer().QueryRow(ctx, `
INSERT INTO membership_roles ("membershipId", role, "isTemporary", "temporaryMode", "temporaryRange", "temporaryAccessStartTime", "temporaryAccessEndTime")
VALUES (@membershipID, @role, @temporary, @mode, @range, @start, @end)
RETURNING role, "isTemporary", "temporaryAccessEndTime"`, args).Scan(&g.Role, &g.IsTemporary, &g.EndsAt)
	if err != nil {
		return g, errutil.DatabaseErr("Create").WithErr(err)
	}
	return g, nil
}

func (p *postgres) SetRole(ctx context.Context, membershipID uuid.UUID, role string) error {
	tag, err := p.conn.Writer().Exec(ctx, `UPDATE membership_roles SET role = @role, "updatedAt" = now() WHERE "membershipId" = @id`,
		pgx.NamedArgs{"id": membershipID, "role": role})
	if err != nil {
		return errutil.DatabaseErr("Update").WithErr(err)
	}
	if tag.RowsAffected() > 0 {
		return nil
	}
	_, err = p.AddRole(ctx, membershipID, role, nil)
	return err
}

func (p *postgres) Lock(ctx context.Context, membershipID uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `SELECT 1 FROM memberships WHERE id = $1 FOR UPDATE`, membershipID); err != nil {
		return errutil.DatabaseErr("LockById").WithErr(err)
	}
	return nil
}

func (p *postgres) Delete(ctx context.Context, membershipID uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" = $1`, membershipID); err != nil {
		return errutil.DatabaseErr("Delete").WithErr(err)
	}
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE id = $1`, membershipID); err != nil {
		return errutil.DatabaseErr("Delete").WithErr(err)
	}
	return nil
}

func (p *postgres) DeleteResourceMembershipsOf(ctx context.Context, projectID string, s models.Subject) error {
	where := `scope = 'resource' AND "scopeProjectId" = @projectID AND ` + actorColumn(s) + ` = @actor`
	args := pgx.NamedArgs{"projectID": projectID, "actor": s.ID}
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" IN (SELECT id FROM memberships WHERE `+where+`)`, args); err != nil {
		return errutil.DatabaseErr("Delete").WithErr(err)
	}
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE `+where, args); err != nil {
		return errutil.DatabaseErr("Delete").WithErr(err)
	}
	return nil
}

const liveRoleMemberships = `(SELECT "membershipId" FROM membership_roles WHERE NOT "isTemporary" OR "temporaryAccessEndTime" > @now)`

func (p *postgres) DeleteLapsedResourceMembers(ctx context.Context, r models.Resource, now time.Time) ([]models.Subject, error) {
	rows, err := p.conn.Writer().Query(ctx, `
DELETE FROM memberships WHERE scope = 'resource' AND "scopeResourceType" = @type AND "scopeResourceId" = @id
  AND id NOT IN `+liveRoleMemberships+`
RETURNING "actorUserId", "actorGroupId", "actorIdentityId"`, pgx.NamedArgs{"type": string(r.Type), "id": r.ID.String(), "now": now})
	if err != nil {
		return nil, errutil.DatabaseErr("DeleteLapsedResourceMembers").WithErr(err)
	}
	defer rows.Close()
	out := []models.Subject{}
	for rows.Next() {
		var userID, groupID, identityID *uuid.UUID
		if err := rows.Scan(&userID, &groupID, &identityID); err != nil {
			return nil, errutil.DatabaseErr("DeleteLapsedResourceMembers").WithErr(err)
		}
		switch {
		case userID != nil:
			out = append(out, models.User(*userID))
		case groupID != nil:
			out = append(out, models.Group(*groupID))
		case identityID != nil:
			out = append(out, models.Identity(*identityID))
		}
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("DeleteLapsedResourceMembers").WithErr(err)
	}
	return out, nil
}

func (p *postgres) CountLiveResourceMembers(ctx context.Context, r models.Resource, now time.Time) (int, error) {
	var n int
	err := p.conn.Writer().QueryRow(ctx, `
SELECT count(*) FROM memberships WHERE scope = 'resource' AND "scopeResourceType" = @type AND "scopeResourceId" = @id
  AND id IN `+liveRoleMemberships, pgx.NamedArgs{"type": string(r.Type), "id": r.ID.String(), "now": now}).Scan(&n)
	if err != nil {
		return 0, errutil.DatabaseErr("CountResourceMembers").WithErr(err)
	}
	return n, nil
}

func (p *postgres) LiveProjectAdmins(ctx context.Context, projectID string, excluded uuid.UUID, now time.Time) (int, int, error) {
	var others, among int
	err := p.conn.Writer().QueryRow(ctx, `
SELECT count(DISTINCT m.id) FILTER (WHERE m.id <> @excluded), count(DISTINCT m.id) FILTER (WHERE m.id = @excluded)
FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
WHERE m.scope = 'project' AND m."scopeProjectId" = @projectID AND m."isActive" AND r.role = 'admin'
  AND (NOT r."isTemporary" OR r."temporaryAccessEndTime" > @now)`,
		pgx.NamedArgs{"projectID": projectID, "excluded": excluded, "now": now}).Scan(&others, &among)
	if err != nil {
		return 0, 0, errutil.DatabaseErr("CountLiveAdmins").WithErr(err)
	}
	return others, among, nil
}

func (p *postgres) DeleteAccessRequests(ctx context.Context, projectID string, userID uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM project_access_requests WHERE "projectId" = $1 AND "requesterUserId" = $2`, projectID, userID); err != nil {
		return errutil.DatabaseErr("Delete").WithErr(err)
	}
	return nil
}

// ActiveOrgAccess reads the primary: it guards grants and runs again after the org-access locks are taken.
func (p *postgres) ActiveOrgAccess(ctx context.Context, orgID uuid.UUID, userIDs, identityIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	out := map[uuid.UUID]bool{}
	if len(userIDs)+len(identityIDs) == 0 {
		return out, nil
	}
	rows, err := p.conn.Reader(pgtx.Primary).Query(ctx, `
WITH org_rows AS (SELECT * FROM memberships WHERE scope = 'organization' AND "scopeOrgId" = @orgID)
SELECT a.id FROM unnest(@users::uuid[]) AS a(id)
WHERE coalesce((SELECT o."isActive" FROM org_rows o WHERE o."actorUserId" = a.id LIMIT 1),
  EXISTS (SELECT 1 FROM org_rows o JOIN user_group_membership g ON g."groupId" = o."actorGroupId" WHERE o."isActive" AND g."userId" = a.id))
UNION
SELECT a.id FROM unnest(@identities::uuid[]) AS a(id)
WHERE coalesce((SELECT o."isActive" FROM org_rows o WHERE o."actorIdentityId" = a.id LIMIT 1),
  EXISTS (SELECT 1 FROM org_rows o JOIN identity_group_membership g ON g."groupId" = o."actorGroupId" WHERE o."isActive" AND g."identityId" = a.id))`,
		pgx.NamedArgs{"orgID": orgID, "users": userIDs, "identities": identityIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("FindActorsWithActiveOrgAccess").WithErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		if err := rows.Scan(&id); err != nil {
			return nil, errutil.DatabaseErr("FindActorsWithActiveOrgAccess").WithErr(err)
		}
		out[id] = true
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("FindActorsWithActiveOrgAccess").WithErr(err)
	}
	return out, nil
}

func (p *postgres) GroupInOrg(ctx context.Context, orgID, groupID uuid.UUID) (bool, error) {
	var ok bool
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships
WHERE scope = 'organization' AND "scopeOrgId" = $1 AND "actorGroupId" = $2 AND "isActive")`, orgID, groupID).Scan(&ok)
	if err != nil {
		return false, errutil.DatabaseErr("Find").WithErr(err)
	}
	return ok, nil
}

func (p *postgres) GroupMembers(ctx context.Context, groupID uuid.UUID) ([]uuid.UUID, []uuid.UUID, error) {
	users, identities := []uuid.UUID{}, []uuid.UUID{}
	err := p.conn.Writer().QueryRow(ctx, `SELECT
  coalesce((SELECT array_agg("userId" ORDER BY "userId") FROM user_group_membership WHERE "groupId" = $1), '{}'),
  coalesce((SELECT array_agg("identityId" ORDER BY "identityId") FROM identity_group_membership WHERE "groupId" = $1), '{}')`,
		groupID).Scan(&users, &identities)
	if err != nil {
		return nil, nil, errutil.DatabaseErr("Find").WithErr(err)
	}
	return users, identities, nil
}
