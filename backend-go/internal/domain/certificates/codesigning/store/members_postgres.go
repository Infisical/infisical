package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const signerMembershipScope = `m.scope = 'resource' AND m."scopeProjectId" = @projectId
	AND m."scopeResourceType" = '` + models.ResourceType + `' AND m."scopeResourceId" = @signerId`

const memberColumns = `m.id, m."actorUserId", m."actorIdentityId", m."actorGroupId", m."createdAt", m."updatedAt",
	r.role, r."customRoleId",
	u.id AS "userId", u."firstName", u."lastName", u.email, u.username,
	i.id AS "identityId", i.name AS "identityName", i."authMethod",
	g.id AS "groupId", g.name AS "groupName", g.slug AS "groupSlug"`

const memberJoins = `
	LEFT JOIN LATERAL (SELECT mr.role, mr."customRoleId" FROM membership_roles mr
		WHERE mr."membershipId" = m.id ORDER BY mr."createdAt" DESC LIMIT 1) r ON true
	LEFT JOIN users u ON u.id = m."actorUserId"
	LEFT JOIN identities i ON i.id = m."actorIdentityId"
	LEFT JOIN groups g ON g.id = m."actorGroupId"`

type memberRow struct {
	ID              uuid.UUID  `db:"id"`
	ActorUserID     *uuid.UUID `db:"actorUserId"`
	ActorIdentityID *uuid.UUID `db:"actorIdentityId"`
	ActorGroupID    *uuid.UUID `db:"actorGroupId"`
	CreatedAt       time.Time  `db:"createdAt"`
	UpdatedAt       time.Time  `db:"updatedAt"`
	Role            *string    `db:"role"`
	CustomRoleID    *uuid.UUID `db:"customRoleId"`
	UserID          *uuid.UUID `db:"userId"`
	FirstName       *string    `db:"firstName"`
	LastName        *string    `db:"lastName"`
	Email           *string    `db:"email"`
	Username        *string    `db:"username"`
	IdentityID      *uuid.UUID `db:"identityId"`
	IdentityName    *string    `db:"identityName"`
	AuthMethod      *string    `db:"authMethod"`
	GroupID         *uuid.UUID `db:"groupId"`
	GroupName       *string    `db:"groupName"`
	GroupSlug       *string    `db:"groupSlug"`
}

func (r *memberRow) model(signerID uuid.UUID) models.Member {
	m := models.Member{
		MembershipID: r.ID, SignerID: signerID, ActorUserID: r.ActorUserID, ActorIdentityID: r.ActorIdentityID,
		ActorGroupID: r.ActorGroupID, CustomRoleID: r.CustomRoleID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
	if r.Role != nil {
		m.Role = *r.Role
	}
	switch {
	case r.ActorUserID != nil && r.UserID != nil:
		m.Details = models.UserDetails(r.FirstName, r.LastName, r.Email, deref(r.Username))
	case r.ActorIdentityID != nil && r.IdentityID != nil:
		m.Details = &models.MemberDetails{Name: r.IdentityName, AuthMethod: r.AuthMethod}
	case r.ActorGroupID != nil && r.GroupID != nil:
		m.Details = &models.MemberDetails{Name: r.GroupName, Slug: r.GroupSlug}
	}
	return m
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func actorColumn(kind models.MemberKind) string {
	switch kind {
	case models.MemberUser:
		return `"actorUserId"`
	case models.MemberIdentity:
		return `"actorIdentityId"`
	default:
		return `"actorGroupId"`
	}
}

// groupMembershipTable is the table holding the kind's group memberships and its member column.
func groupMembershipTable(kind models.MemberKind) (table, column string) {
	if kind == models.MemberIdentity {
		return "identity_group_membership", `"identityId"`
	}
	return "user_group_membership", `"userId"`
}

func memberErr(op string, err error) error { return dbErr("members."+op, err) }

func (s *postgres) ListMembers(ctx context.Context, projectID string, signerID uuid.UUID) ([]models.Member, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+memberColumns+` FROM memberships m`+memberJoins+`
		WHERE `+signerMembershipScope+` ORDER BY m."createdAt", m.id`,
		pgx.NamedArgs{"projectId": projectID, "signerId": signerID.String()})
	if err != nil {
		return nil, memberErr("ListMembers", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[memberRow])
	if err != nil {
		return nil, memberErr("ListMembers", err)
	}
	out := make([]models.Member, 0, len(found))
	for i := range found {
		out = append(out, found[i].model(signerID))
	}
	return out, nil
}

func (s *postgres) FindMember(ctx context.Context, projectID string, signerID uuid.UUID, ref models.MemberRef) (*models.Member, error) {
	// Read from the primary: the membership found is the one about to be changed or removed.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+memberColumns+` FROM memberships m`+memberJoins+`
		WHERE `+signerMembershipScope+` AND m.`+actorColumn(ref.Kind)+` = @memberId ORDER BY m."createdAt", m.id LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "signerId": signerID.String(), "memberId": ref.ID})
	if err != nil {
		return nil, memberErr("FindMember", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[memberRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, memberErr("FindMember", err)
	}
	m := row.model(signerID)
	return &m, nil
}

func (s *postgres) HasProjectMembership(ctx context.Context, projectID string, ref models.MemberRef) (bool, error) {
	var found bool
	// Read from the primary: the answer guards the membership insert in the same transaction.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships m
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND m.`+actorColumn(ref.Kind)+` = @id)`,
		pgx.NamedArgs{"projectId": projectID, "id": ref.ID}).Scan(&found)
	if err != nil {
		return false, memberErr("HasProjectMembership", err)
	}
	return found, nil
}

func (s *postgres) ProjectUserMembers(ctx context.Context, projectID string, userIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	out := map[uuid.UUID]bool{}
	if len(userIDs) == 0 {
		return out, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT DISTINCT m."actorUserId" FROM memberships m
		WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND m."actorUserId" = ANY(@ids)`,
		pgx.NamedArgs{"projectId": projectID, "ids": userIDs})
	if err != nil {
		return nil, memberErr("ProjectUserMembers", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, memberErr("ProjectUserMembers", err)
	}
	for _, id := range ids {
		out[id] = true
	}
	return out, nil
}

func (s *postgres) UserIDsByUsername(ctx context.Context, usernames []string) (map[string]uuid.UUID, error) {
	out := map[string]uuid.UUID{}
	if len(usernames) == 0 {
		return out, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id, username FROM users WHERE username = ANY(@names)`,
		pgx.NamedArgs{"names": usernames})
	if err != nil {
		return nil, memberErr("UserIDsByUsername", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		var username string
		if err := rows.Scan(&id, &username); err != nil {
			return nil, memberErr("UserIDsByUsername", err)
		}
		out[username] = id
	}
	if err := rows.Err(); err != nil {
		return nil, memberErr("UserIDsByUsername", err)
	}
	return out, nil
}

func (s *postgres) OrgPresence(ctx context.Context, orgID uuid.UUID, ref models.MemberRef) (models.OrgPresence, error) {
	// Read from the primary: inside a transaction this re-checks access under the org access locks.
	conn := s.conn.Reader(pgtx.Primary)
	args := pgx.NamedArgs{"orgId": orgID, "id": ref.ID}
	var presence models.OrgPresence
	err := conn.QueryRow(ctx, `SELECT m."isActive" FROM memberships m
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m.`+actorColumn(ref.Kind)+` = @id
		ORDER BY m."createdAt" LIMIT 1`, args).Scan(&presence.RowActive)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
	case err != nil:
		return presence, memberErr("OrgPresence", err)
	default:
		presence.HasRow = true
		presence.ActiveAccess = presence.RowActive
		return presence, nil
	}
	if ref.Kind == models.MemberGroup {
		return presence, nil
	}
	table, column := groupMembershipTable(ref.Kind)
	err = conn.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships m JOIN `+table+` gm ON gm."groupId" = m."actorGroupId"
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive" AND gm.`+column+` = @id)`,
		args).Scan(&presence.ActiveAccess)
	if err != nil {
		return presence, memberErr("OrgPresence", err)
	}
	return presence, nil
}

func (s *postgres) LockOrgAccess(ctx context.Context, orgID uuid.UUID, actorID uuid.UUID) error {
	conn := s.conn.Writer()
	var rootOrgID *uuid.UUID
	err := conn.QueryRow(ctx, `SELECT "rootOrgId" FROM organizations WHERE id = @orgId`, pgx.NamedArgs{"orgId": orgID}).Scan(&rootOrgID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return memberErr("LockOrgAccess", err)
	}
	scope := orgID
	if rootOrgID != nil {
		scope = *rootOrgID
	}
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_xact_lock_shared($1)`,
		keystore.PgLockOrgAccessReconcileScope(strings.ToLower(scope.String()))); err != nil {
		return memberErr("LockOrgAccess", err)
	}
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`,
		keystore.PgLockOrgAccessReconcile(strings.ToLower(actorID.String()))); err != nil {
		return memberErr("LockOrgAccess", err)
	}
	return nil
}

func (s *postgres) GroupMembers(ctx context.Context, kind models.MemberKind, groupIDs []uuid.UUID) ([]models.GroupMember, error) {
	if len(groupIDs) == 0 {
		return []models.GroupMember{}, nil
	}
	table, column := groupMembershipTable(kind)
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT "groupId", `+column+` FROM `+table+`
		WHERE "groupId" = ANY(@ids) ORDER BY "createdAt", id`, pgx.NamedArgs{"ids": groupIDs})
	if err != nil {
		return nil, memberErr("GroupMembers", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.GroupMember, error) {
		var gm models.GroupMember
		err := row.Scan(&gm.GroupID, &gm.MemberID)
		return gm, err
	})
	if err != nil {
		return nil, memberErr("GroupMembers", err)
	}
	return out, nil
}

func (s *postgres) ActorDetails(ctx context.Context, kind models.MemberKind, ids []uuid.UUID) (map[uuid.UUID]*models.MemberDetails, error) {
	out := map[uuid.UUID]*models.MemberDetails{}
	if len(ids) == 0 {
		return out, nil
	}
	reader := s.conn.Reader(pgtx.Replica)
	args := pgx.NamedArgs{"ids": ids}
	var rows pgx.Rows
	var err error
	if kind == models.MemberIdentity {
		rows, err = reader.Query(ctx, `SELECT id, name, "authMethod" FROM identities WHERE id = ANY(@ids)`, args)
	} else {
		rows, err = reader.Query(ctx, `SELECT id, "firstName", "lastName", email, username FROM users WHERE id = ANY(@ids)`, args)
	}
	if err != nil {
		return nil, memberErr("ActorDetails", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		if kind == models.MemberIdentity {
			var name string
			var authMethod *string
			if err := rows.Scan(&id, &name, &authMethod); err != nil {
				return nil, memberErr("ActorDetails", err)
			}
			out[id] = &models.MemberDetails{Name: &name, AuthMethod: authMethod}
			continue
		}
		var first, last, email *string
		var username string
		if err := rows.Scan(&id, &first, &last, &email, &username); err != nil {
			return nil, memberErr("ActorDetails", err)
		}
		out[id] = models.UserDetails(first, last, email, username)
	}
	if err := rows.Err(); err != nil {
		return nil, memberErr("ActorDetails", err)
	}
	return out, nil
}

func (s *postgres) CreateMember(ctx context.Context, in *NewMember) (*models.Member, error) {
	conn := s.conn.Writer()
	m := models.Member{SignerID: in.SignerID, Role: string(in.Role)}
	id := in.Member.ID
	switch in.Member.Kind {
	case models.MemberUser:
		m.ActorUserID = &id
	case models.MemberIdentity:
		m.ActorIdentityID = &id
	case models.MemberGroup:
		m.ActorGroupID = &id
	}
	err := conn.QueryRow(ctx, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId",
			"actorIdentityId", "actorGroupId", "scopeResourceType", "scopeResourceId", "isActive")
		VALUES ('resource', @orgId, @projectId, @userId, @identityId, @groupId, @resourceType, @signerId, true)
		RETURNING id, "createdAt", "updatedAt"`,
		pgx.NamedArgs{
			"orgId": in.OrgID, "projectId": in.ProjectID, "userId": m.ActorUserID, "identityId": m.ActorIdentityID,
			"groupId": m.ActorGroupID, "resourceType": models.ResourceType, "signerId": in.SignerID.String(),
		}).Scan(&m.MembershipID, &m.CreatedAt, &m.UpdatedAt)
	if err != nil {
		return nil, memberErr("CreateMember", err)
	}
	if _, err := conn.Exec(ctx, `INSERT INTO membership_roles ("membershipId", role) VALUES (@id, @role)`,
		pgx.NamedArgs{"id": m.MembershipID, "role": string(in.Role)}); err != nil {
		return nil, memberErr("CreateMember", err)
	}
	return &m, nil
}

func (s *postgres) UpdateMemberRole(ctx context.Context, membershipID uuid.UUID, role models.Role) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE membership_roles SET role = @role, "customRoleId" = NULL, "updatedAt" = now()
		WHERE "membershipId" = @id`, pgx.NamedArgs{"id": membershipID, "role": string(role)})
	if err != nil {
		return memberErr("UpdateMemberRole", err)
	}
	return nil
}

func (s *postgres) DeleteMember(ctx context.Context, membershipID uuid.UUID) error {
	conn := s.conn.Writer()
	args := pgx.NamedArgs{"id": membershipID}
	if _, err := conn.Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" = @id`, args); err != nil {
		return memberErr("DeleteMember", err)
	}
	if _, err := conn.Exec(ctx, `DELETE FROM memberships WHERE id = @id`, args); err != nil {
		return memberErr("DeleteMember", err)
	}
	return nil
}
