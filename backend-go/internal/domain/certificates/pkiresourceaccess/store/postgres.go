package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query PKI resource access").WithErrf("%s: %w", op, err)
}

var actorColumn = map[models.MemberKind]string{
	models.MemberUser:     `"actorUserId"`,
	models.MemberIdentity: `"actorIdentityId"`,
	models.MemberGroup:    `"actorGroupId"`,
}

// actorGroups selects the groups whose access the actor inherits; a pending user is not yet in the group.
var actorGroups = map[models.MemberKind]string{
	models.MemberUser:     `SELECT "groupId" FROM user_group_membership WHERE "userId" = @actorId AND "isPending" = false`,
	models.MemberIdentity: `SELECT "groupId" FROM identity_group_membership WHERE "identityId" = @actorId`,
}

// actorOrGroups matches a membership held by the actor or by one of its groups.
func actorOrGroups(kind models.MemberKind) string {
	cond := `m.` + actorColumn[kind] + ` = @actorId`
	if groups, ok := actorGroups[kind]; ok {
		cond = `(` + cond + ` OR m."actorGroupId" IN (` + groups + `))`
	}
	return cond
}

var resourceTables = map[models.ResourceType]string{
	models.CertificateAuthority: `SELECT id::text, name FROM certificate_authorities WHERE id::text = @id AND "projectId" = @projectId`,
	models.CertificatePolicy:    `SELECT id::text, name FROM pki_certificate_policies WHERE id::text = @id AND "projectId" = @projectId`,
	models.CertificateProfile:   `SELECT id::text, slug FROM pki_certificate_profiles WHERE id::text = @id AND "projectId" = @projectId`,
}

func (s *postgres) FindResource(ctx context.Context, projectID string, t models.ResourceType, id string) (*models.Resource, error) {
	var r models.Resource
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, resourceTables[t], pgx.NamedArgs{"id": id, "projectId": projectID}).Scan(&r.ID, &r.Name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("pkiresourceaccess.FindResource", err)
	}
	return &r, nil
}

type membershipRow struct {
	ID              uuid.UUID  `db:"id"`
	ActorUserID     *uuid.UUID `db:"actorUserId"`
	ActorIdentityID *uuid.UUID `db:"actorIdentityId"`
	ActorGroupID    *uuid.UUID `db:"actorGroupId"`
	IsActive        bool       `db:"isActive"`
	CreatedAt       time.Time  `db:"createdAt"`
	UpdatedAt       time.Time  `db:"updatedAt"`
}

type roleRow struct {
	MembershipID uuid.UUID  `db:"membershipId"`
	Role         string     `db:"role"`
	CustomRoleID *uuid.UUID `db:"customRoleId"`
	IsTemporary  bool       `db:"isTemporary"`
	Start        *time.Time `db:"temporaryAccessStartTime"`
	End          *time.Time `db:"temporaryAccessEndTime"`
}

func (r roleRow) assignment() models.RoleAssignment {
	return models.RoleAssignment{Role: r.Role, CustomRoleID: r.CustomRoleID, IsTemporary: r.IsTemporary, Start: r.Start, End: r.End}
}

const roleColumns = `r."membershipId", r.role, r."customRoleId", r."isTemporary", r."temporaryAccessStartTime", r."temporaryAccessEndTime"`

const scopeCondition = `m.scope = 'resource' AND m."scopeProjectId" = @projectId
	AND m."scopeResourceType" = @resourceType AND m."scopeResourceId" = @resourceId`

func scopeArgs(scope models.Scope) pgx.NamedArgs {
	return pgx.NamedArgs{"projectId": scope.ProjectID, "resourceType": string(scope.ResourceType), "resourceId": scope.ResourceID}
}

func (s *postgres) queryMemberships(ctx context.Context, q pg.Querier, where string, args pgx.NamedArgs) ([]models.Membership, error) {
	rows, err := q.Query(ctx, `SELECT m.id, m."actorUserId", m."actorIdentityId", m."actorGroupId", m."isActive", m."createdAt", m."updatedAt"
		FROM memberships m WHERE `+where+` ORDER BY m."createdAt", m.id`, args)
	if err != nil {
		return nil, dbErr("pkiresourceaccess.queryMemberships", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[membershipRow])
	if err != nil {
		return nil, dbErr("pkiresourceaccess.queryMemberships", err)
	}
	if len(found) == 0 {
		return []models.Membership{}, nil
	}
	ids := make([]uuid.UUID, len(found))
	for i, r := range found {
		ids[i] = r.ID
	}
	roleRows, err := q.Query(ctx, `SELECT `+roleColumns+` FROM membership_roles r WHERE r."membershipId" = ANY(@ids) ORDER BY r."createdAt", r.id`,
		pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, dbErr("pkiresourceaccess.queryMemberships", err)
	}
	roles, err := pgx.CollectRows(roleRows, pgx.RowToStructByName[roleRow])
	if err != nil {
		return nil, dbErr("pkiresourceaccess.queryMemberships", err)
	}
	byMembership := map[uuid.UUID][]models.RoleAssignment{}
	for _, r := range roles {
		byMembership[r.MembershipID] = append(byMembership[r.MembershipID], r.assignment())
	}
	memberships := make([]models.Membership, len(found))
	for i, r := range found {
		m := models.Membership{ID: r.ID, IsActive: r.IsActive, Roles: byMembership[r.ID], CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
		switch {
		case r.ActorUserID != nil:
			m.Kind, m.ActorID = models.MemberUser, *r.ActorUserID
		case r.ActorIdentityID != nil:
			m.Kind, m.ActorID = models.MemberIdentity, *r.ActorIdentityID
		case r.ActorGroupID != nil:
			m.Kind, m.ActorID = models.MemberGroup, *r.ActorGroupID
		}
		memberships[i] = m
	}
	return memberships, nil
}

func (s *postgres) ListMemberships(ctx context.Context, scope models.Scope) ([]models.Membership, error) {
	return s.queryMemberships(ctx, s.conn.Reader(pgtx.Primary), scopeCondition, scopeArgs(scope))
}

func first(memberships []models.Membership, err error) (*models.Membership, error) {
	if err != nil || len(memberships) == 0 {
		return nil, err
	}
	return &memberships[0], nil
}

func (s *postgres) FindMembership(ctx context.Context, scope models.Scope, id uuid.UUID) (*models.Membership, error) {
	args := scopeArgs(scope)
	args["id"] = id
	return first(s.queryMemberships(ctx, s.conn.Reader(pgtx.Primary), scopeCondition+` AND m.id = @id`, args))
}

func (s *postgres) FindMembershipOf(ctx context.Context, scope models.Scope, kind models.MemberKind, actorID uuid.UUID) (*models.Membership, error) {
	args := scopeArgs(scope)
	args["actorId"] = actorID
	return first(s.queryMemberships(ctx, s.conn.Reader(pgtx.Primary), scopeCondition+` AND m.`+actorColumn[kind]+` = @actorId`, args))
}

func (s *postgres) heldRoles(ctx context.Context, q pg.Querier, where string, args pgx.NamedArgs) ([]models.RoleAssignment, int, error) {
	rows, err := q.Query(ctx, `SELECT `+roleColumns+` FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
		WHERE m."isActive" = true AND `+where, args)
	if err != nil {
		return nil, 0, err
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[roleRow])
	if err != nil {
		return nil, 0, err
	}
	roles := make([]models.RoleAssignment, len(found))
	memberships := map[uuid.UUID]bool{}
	for i, r := range found {
		roles[i] = r.assignment()
		memberships[r.MembershipID] = true
	}
	return roles, len(memberships), nil
}

func (s *postgres) inOrg(ctx context.Context, q pg.Querier, args pgx.NamedArgs, kind models.MemberKind) (bool, error) {
	var active bool
	err := q.QueryRow(ctx, `SELECT "isActive" FROM memberships WHERE scope = 'organization' AND "scopeOrgId" = @orgId AND `+
		actorColumn[kind]+` = @actorId ORDER BY "createdAt" LIMIT 1`, args).Scan(&active)
	if err == nil {
		return active, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return false, err
	}
	groups, ok := actorGroups[kind]
	if !ok {
		return false, nil
	}
	var viaGroup bool
	err = q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships m WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId
		AND m."isActive" = true AND m."actorGroupId" IN (`+groups+`))`, args).Scan(&viaGroup)
	return viaGroup, err
}

func (s *postgres) Standing(ctx context.Context, orgID uuid.UUID, projectID string, kind models.MemberKind, actorID uuid.UUID, resource *models.Scope) (models.Standing, error) {
	q := s.conn.Reader(pgtx.Primary)
	args := pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "actorId": actorID}
	var st models.Standing
	var err error
	if st.InOrg, err = s.inOrg(ctx, q, args, kind); err != nil {
		return st, dbErr("pkiresourceaccess.Standing", err)
	}
	if st.ProductRoles, _, err = s.heldRoles(ctx, q, `m.scope = 'project' AND m."scopeProjectId" = @projectId AND `+actorOrGroups(kind), args); err != nil {
		return st, dbErr("pkiresourceaccess.Standing", err)
	}
	if resource == nil {
		return st, nil
	}
	args["resourceType"], args["resourceId"] = string(resource.ResourceType), resource.ResourceID
	var held int
	if st.ResourceRoles, held, err = s.heldRoles(ctx, q, scopeCondition+` AND `+actorOrGroups(kind), args); err != nil {
		return st, dbErr("pkiresourceaccess.Standing", err)
	}
	st.HasResourceMembership = held > 0
	return st, nil
}

func (s *postgres) MyResourceRoles(ctx context.Context, projectID string, t models.ResourceType, kind models.MemberKind, actorID uuid.UUID) ([]models.ResourceRole, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT m."scopeResourceId", `+roleColumns+`
		FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
		WHERE m."isActive" = true AND m.scope = 'resource' AND m."scopeProjectId" = @projectId
			AND m."scopeResourceType" = @resourceType AND `+actorOrGroups(kind),
		pgx.NamedArgs{"projectId": projectID, "resourceType": string(t), "actorId": actorID})
	if err != nil {
		return nil, dbErr("pkiresourceaccess.MyResourceRoles", err)
	}
	var held []models.ResourceRole
	for rows.Next() {
		var resourceID string
		var r roleRow
		if err := rows.Scan(&resourceID, &r.MembershipID, &r.Role, &r.CustomRoleID, &r.IsTemporary, &r.Start, &r.End); err != nil {
			rows.Close()
			return nil, dbErr("pkiresourceaccess.MyResourceRoles", err)
		}
		held = append(held, models.ResourceRole{ResourceID: resourceID, Role: r.assignment()})
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("pkiresourceaccess.MyResourceRoles", err)
	}
	return held, nil
}

func (s *postgres) InsertMembership(ctx context.Context, scope models.Scope, kind models.MemberKind, actorID uuid.UUID, role models.Role) (*models.Membership, error) {
	db := s.conn.Writer()
	args := scopeArgs(scope)
	args["orgId"], args["actorId"], args["role"] = scope.OrgID, actorID, string(role)
	var id uuid.UUID
	err := db.QueryRow(ctx, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", `+actorColumn[kind]+`, "isActive")
		VALUES ('resource', @orgId, @projectId, @resourceType, @resourceId, @actorId, true) RETURNING id`, args).Scan(&id)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, ErrAlreadyGranted
	}
	if err != nil {
		return nil, dbErr("pkiresourceaccess.InsertMembership", err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO membership_roles ("membershipId", role, "isTemporary") VALUES (@id, @role, false)`,
		pgx.NamedArgs{"id": id, "role": string(role)}); err != nil {
		return nil, dbErr("pkiresourceaccess.InsertMembership", err)
	}
	args["id"] = id
	return first(s.queryMemberships(ctx, db, scopeCondition+` AND m.id = @id`, args))
}

func (s *postgres) ReplaceRole(ctx context.Context, membershipID uuid.UUID, role models.Role) error {
	db := s.conn.Writer()
	args := pgx.NamedArgs{"id": membershipID, "role": string(role)}
	if _, err := db.Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" = @id`, args); err != nil {
		return dbErr("pkiresourceaccess.ReplaceRole", err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO membership_roles ("membershipId", role, "isTemporary") VALUES (@id, @role, false)`, args); err != nil {
		return dbErr("pkiresourceaccess.ReplaceRole", err)
	}
	if _, err := db.Exec(ctx, `UPDATE memberships SET "updatedAt" = now() WHERE id = @id`, args); err != nil {
		return dbErr("pkiresourceaccess.ReplaceRole", err)
	}
	return nil
}

func (s *postgres) DeleteMembership(ctx context.Context, membershipID uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE id = @id`, pgx.NamedArgs{"id": membershipID}); err != nil {
		return dbErr("pkiresourceaccess.DeleteMembership", err)
	}
	return nil
}

func (s *postgres) LockLastAdmin(ctx context.Context, scope models.Scope) error {
	if _, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, keystore.PgLockLastAdminGuard("resource", scope.LockKey())); err != nil {
		return dbErr("pkiresourceaccess.LockLastAdmin", err)
	}
	return nil
}

func (s *postgres) LockOrgAccess(ctx context.Context, orgID uuid.UUID, actorID uuid.UUID) error {
	db := s.conn.Writer()
	var rootOrgID *string
	err := db.QueryRow(ctx, `SELECT "rootOrgId"::text FROM organizations WHERE id = @orgId`, pgx.NamedArgs{"orgId": orgID}).Scan(&rootOrgID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return dbErr("pkiresourceaccess.LockOrgAccess", err)
	}
	scope := orgID.String()
	if rootOrgID != nil {
		scope = strings.ToLower(*rootOrgID)
	}
	if _, err := db.Exec(ctx, `SELECT pg_advisory_xact_lock_shared($1)`, keystore.PgLockOrgAccessReconcileScope(scope)); err != nil {
		return dbErr("pkiresourceaccess.LockOrgAccess", err)
	}
	if _, err := db.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, keystore.PgLockOrgAccessReconcile(actorID.String())); err != nil {
		return dbErr("pkiresourceaccess.LockOrgAccess", err)
	}
	return nil
}
