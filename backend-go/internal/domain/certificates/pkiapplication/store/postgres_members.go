package store

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type memberRow struct {
	ID              uuid.UUID  `db:"id"`
	ActorUserID     *uuid.UUID `db:"actorUserId"`
	ActorIdentityID *uuid.UUID `db:"actorIdentityId"`
	ActorGroupID    *uuid.UUID `db:"actorGroupId"`
	ScopeResourceID string     `db:"scopeResourceId"`
	Role            *string    `db:"role"`
	CustomRoleID    *uuid.UUID `db:"customRoleId"`
	CreatedAt       time.Time  `db:"createdAt"`
	UpdatedAt       time.Time  `db:"updatedAt"`
}

func (r memberRow) member() models.Member {
	m := models.Member{
		MembershipID: r.ID, ApplicationID: uuid.MustParse(r.ScopeResourceID), CustomRoleID: r.CustomRoleID,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
	if r.Role != nil {
		m.Role = *r.Role
	}
	switch {
	case r.ActorUserID != nil:
		m.Kind, m.ActorID = models.MemberUser, *r.ActorUserID
	case r.ActorIdentityID != nil:
		m.Kind, m.ActorID = models.MemberIdentity, *r.ActorIdentityID
	case r.ActorGroupID != nil:
		m.Kind, m.ActorID = models.MemberGroup, *r.ActorGroupID
	}
	return m
}

var actorColumn = map[models.MemberKind]string{
	models.MemberUser:     `"actorUserId"`,
	models.MemberIdentity: `"actorIdentityId"`,
	models.MemberGroup:    `"actorGroupId"`,
}

// memberSelect reads application memberships with one of their roles; a membership carries one role.
const memberSelect = `
	SELECT m.id, m."actorUserId", m."actorIdentityId", m."actorGroupId", m."scopeResourceId",
		r.role, r."customRoleId", m."createdAt", m."updatedAt"
	FROM memberships m
	LEFT JOIN LATERAL (
		SELECT role, "customRoleId" FROM membership_roles WHERE "membershipId" = m.id ORDER BY "createdAt" DESC LIMIT 1
	) r ON true
	WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId
		AND m."scopeResourceType" = @resourceType AND m."scopeResourceId" = @applicationId`

func queryMembers(ctx context.Context, q pg.Querier, query string, args pgx.NamedArgs) ([]models.Member, error) {
	rows, err := q.Query(ctx, query, args)
	if err != nil {
		return nil, err
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[memberRow])
	if err != nil {
		return nil, err
	}
	members := make([]models.Member, len(found))
	for i, r := range found {
		members[i] = r.member()
	}
	return members, nil
}

func memberArgs(projectID string, applicationID uuid.UUID) pgx.NamedArgs {
	return pgx.NamedArgs{"projectId": projectID, "resourceType": models.ResourceType, "applicationId": applicationID.String()}
}

func (s *postgres) ListMembers(ctx context.Context, projectID string, applicationID uuid.UUID, kind *models.MemberKind) ([]models.Member, error) {
	query := memberSelect
	if kind != nil {
		query += ` AND m.` + actorColumn[*kind] + ` IS NOT NULL`
	}
	members, err := queryMembers(ctx, s.conn.Reader(pgtx.Replica), query+` ORDER BY m."createdAt", m.id`, memberArgs(projectID, applicationID))
	if err != nil {
		return nil, dbErr("pkiapplication.ListMembers", err)
	}
	return members, nil
}

// FindMember reads the primary: it guards adding, updating and removing a member.
func (s *postgres) FindMember(ctx context.Context, projectID string, applicationID uuid.UUID, kind models.MemberKind, actorID uuid.UUID) (*models.Member, error) {
	args := memberArgs(projectID, applicationID)
	args["actorId"] = actorID
	members, err := queryMembers(ctx, s.conn.Reader(pgtx.Primary), memberSelect+` AND m.`+actorColumn[kind]+` = @actorId ORDER BY m."createdAt" LIMIT 1`, args)
	if err != nil {
		return nil, dbErr("pkiapplication.FindMember", err)
	}
	if len(members) == 0 {
		return nil, nil
	}
	return &members[0], nil
}

// CountActiveMembers reads the primary: it guards the member cap.
func (s *postgres) CountActiveMembers(ctx context.Context, applicationID uuid.UUID) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT count(m.id)::int FROM memberships m
		WHERE m.scope = 'resource' AND m."scopeResourceType" = @resourceType AND m."scopeResourceId" = @applicationId
			AND m.id IN (SELECT "membershipId" FROM membership_roles WHERE "isTemporary" = false OR "temporaryAccessEndTime" > now())`,
		pgx.NamedArgs{"resourceType": models.ResourceType, "applicationId": applicationID.String()}).Scan(&count)
	if err != nil {
		return 0, dbErr("pkiapplication.CountActiveMembers", err)
	}
	return count, nil
}

func (s *postgres) memberByID(ctx context.Context, membershipID uuid.UUID) (*models.Member, error) {
	members, err := queryMembers(ctx, s.conn.Writer(), `
		SELECT m.id, m."actorUserId", m."actorIdentityId", m."actorGroupId", m."scopeResourceId",
			r.role, r."customRoleId", m."createdAt", m."updatedAt"
		FROM memberships m
		LEFT JOIN LATERAL (
			SELECT role, "customRoleId" FROM membership_roles WHERE "membershipId" = m.id ORDER BY "createdAt" DESC LIMIT 1
		) r ON true
		WHERE m.id = @id`, pgx.NamedArgs{"id": membershipID})
	if err != nil || len(members) == 0 {
		return nil, err
	}
	return &members[0], nil
}

func (s *postgres) AddMember(ctx context.Context, m models.NewMember) (*models.Member, error) {
	var id uuid.UUID
	err := s.conn.Writer().QueryRow(ctx, `
		WITH membership AS (
			INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId",
				"actorUserId", "actorIdentityId", "actorGroupId", "isActive")
			VALUES ('resource', @orgId, @projectId, @resourceType, @applicationId, @userId, @identityId, @groupId, true)
			RETURNING id
		), role AS (
			INSERT INTO membership_roles ("membershipId", role) SELECT id, @role FROM membership
		)
		SELECT id FROM membership`,
		pgx.NamedArgs{
			"orgId": m.OrgID, "projectId": m.ProjectID, "resourceType": models.ResourceType, "applicationId": m.ApplicationID.String(),
			"userId": actorIf(m, models.MemberUser), "identityId": actorIf(m, models.MemberIdentity), "groupId": actorIf(m, models.MemberGroup),
			"role": m.Role,
		}).Scan(&id)
	if err != nil {
		return nil, dbErr("pkiapplication.AddMember", err)
	}
	member, err := s.memberByID(ctx, id)
	if err != nil {
		return nil, dbErr("pkiapplication.AddMember", err)
	}
	return member, nil
}

func actorIf(m models.NewMember, kind models.MemberKind) *uuid.UUID {
	if m.Kind != kind {
		return nil
	}
	return &m.ActorID
}

func (s *postgres) SetMemberRole(ctx context.Context, membershipID uuid.UUID, role string) (*models.Member, error) {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE membership_roles SET role = @role, "customRoleId" = NULL, "updatedAt" = now() WHERE "membershipId" = @id`,
		pgx.NamedArgs{"role": role, "id": membershipID})
	if err != nil {
		return nil, dbErr("pkiapplication.SetMemberRole", err)
	}
	member, err := s.memberByID(ctx, membershipID)
	if err != nil {
		return nil, dbErr("pkiapplication.SetMemberRole", err)
	}
	return member, nil
}

func (s *postgres) RemoveMember(ctx context.Context, membershipID uuid.UUID) error {
	args := pgx.NamedArgs{"id": membershipID}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" = @id`, args); err != nil {
		return dbErr("pkiapplication.RemoveMember", err)
	}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE id = @id`, args); err != nil {
		return dbErr("pkiapplication.RemoveMember", err)
	}
	return nil
}

var groupMembershipOf = map[models.MemberKind][2]string{
	models.MemberUser:     {"user_group_membership", `"userId"`},
	models.MemberIdentity: {"identity_group_membership", `"identityId"`},
}

// OrgPresence reads the primary: it guards adding a member, and runs again under the access lock.
func (s *postgres) OrgPresence(ctx context.Context, orgID uuid.UUID, kind models.MemberKind, actorID uuid.UUID) (models.OrgPresence, error) {
	args := pgx.NamedArgs{"orgId": orgID, "actorId": actorID}
	db := s.conn.Reader(pgtx.Primary)
	var active bool
	err := db.QueryRow(ctx, `SELECT "isActive" FROM memberships WHERE scope = 'organization' AND "scopeOrgId" = @orgId AND `+
		actorColumn[kind]+` = @actorId ORDER BY "createdAt" LIMIT 1`, args).Scan(&active)
	switch {
	case err == nil && active:
		return models.InOrg, nil
	case err == nil:
		return models.DeactivatedInOrg, nil
	case !errors.Is(err, pgx.ErrNoRows):
		return models.NotInOrg, dbErr("pkiapplication.OrgPresence", err)
	}
	group, ok := groupMembershipOf[kind]
	if !ok {
		return models.NotInOrg, nil
	}
	var viaGroup bool
	err = db.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM memberships m JOIN `+group[0]+` g ON g."groupId" = m."actorGroupId"
			WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive" = true AND g.`+group[1]+` = @actorId
		)`, args).Scan(&viaGroup)
	if err != nil {
		return models.NotInOrg, dbErr("pkiapplication.OrgPresence", err)
	}
	if viaGroup {
		return models.InOrg, nil
	}
	return models.NotInOrg, nil
}

func (s *postgres) LockOrgAccess(ctx context.Context, orgID uuid.UUID, actorIDs []uuid.UUID) error {
	if len(actorIDs) == 0 {
		return nil
	}
	db := s.conn.Writer()
	var rootOrgID *string
	err := db.QueryRow(ctx, `SELECT "rootOrgId"::text FROM organizations WHERE id = @orgId`, pgx.NamedArgs{"orgId": orgID}).Scan(&rootOrgID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return dbErr("pkiapplication.LockOrgAccess", err)
	}
	scope := orgID.String()
	if rootOrgID != nil {
		scope = strings.ToLower(*rootOrgID)
	}
	if _, err := db.Exec(ctx, `SELECT pg_advisory_xact_lock_shared($1)`, keystore.PgLockOrgAccessReconcileScope(scope)); err != nil {
		return dbErr("pkiapplication.LockOrgAccess", err)
	}
	ids := make([]string, 0, len(actorIDs))
	for _, id := range actorIDs {
		ids = append(ids, id.String())
	}
	slices.Sort(ids)
	ids = slices.Compact(ids)
	for _, id := range ids {
		if _, err := db.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, keystore.PgLockOrgAccessReconcile(id)); err != nil {
			return dbErr("pkiapplication.LockOrgAccess", err)
		}
	}
	return nil
}

// ProjectMembers reads the primary: it guards adding a member.
func (s *postgres) ProjectMembers(ctx context.Context, projectID string, kind models.MemberKind, actorIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	found := map[uuid.UUID]bool{}
	if len(actorIDs) == 0 {
		return found, nil
	}
	query := `SELECT ` + actorColumn[kind] + ` FROM memberships
		WHERE scope = 'project' AND "scopeProjectId" = @projectId AND ` + actorColumn[kind] + ` = ANY(@ids)`
	if group, ok := groupMembershipOf[kind]; ok {
		query += ` UNION SELECT g.` + group[1] + ` FROM ` + group[0] + ` g
			WHERE g.` + group[1] + ` = ANY(@ids) AND g."groupId" IN (
				SELECT "actorGroupId" FROM memberships WHERE scope = 'project' AND "scopeProjectId" = @projectId AND "actorGroupId" IS NOT NULL)`
	}
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, query, pgx.NamedArgs{"projectId": projectID, "ids": actorIDs})
	if err != nil {
		return nil, dbErr("pkiapplication.ProjectMembers", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, dbErr("pkiapplication.ProjectMembers", err)
	}
	for _, id := range ids {
		found[id] = true
	}
	return found, nil
}
