package store

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RoleHolderRule says who counts as holding a role when the last holder is guarded. The scope's owner decides.
type RoleHolderRule struct {
	UsersOnly                bool
	CountsUnexpiredTemporary bool
}

// RoleHolderCount narrows a count of a scope's active holders of a role.
type RoleHolderCount struct {
	Scope                models.Scope
	Role                 string
	Holders              RoleHolderRule
	ExcludeMembershipIDs []uuid.UUID
	// OnlyMembershipIDs, when not nil, counts only among these memberships.
	OnlyMembershipIDs []uuid.UUID
}

// Memberships stores memberships with their role assignments. Lists are ordered by id; each membership's
// roles are in the order they were assigned.
type Memberships interface {
	FindByActors(ctx context.Context, scope models.Scope, actors []models.Actor, from pgtx.ReadFrom) ([]*models.Membership, error)
	// FindDirectInProject returns the actor's own project and resource rows in the project.
	FindDirectInProject(ctx context.Context, orgID uuid.UUID, projectID string, actor models.Actor, from pgtx.ReadFrom) ([]*models.Membership, error)
	FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Membership, error)
	// FindByIDs and ListByScope keep only memberships of actorKind when it is not empty.
	FindByIDs(ctx context.Context, scope models.Scope, ids []uuid.UUID, actorKind models.ActorKind, from pgtx.ReadFrom) ([]*models.Membership, error)
	ListByScope(ctx context.Context, scope models.Scope, actorKind models.ActorKind, from pgtx.ReadFrom) ([]*models.Membership, error)
	Insert(ctx context.Context, membership *models.Membership) error
	// Save writes the state and, when they changed, replaces the roles. It returns the stored membership.
	Save(ctx context.Context, membership *models.Membership) (*models.Membership, error)
	DeleteByIDs(ctx context.Context, ids []uuid.UUID) error
	// LockByIDs locks the rows in id order and returns the ids that still exist.
	LockByIDs(ctx context.Context, ids []uuid.UUID) ([]uuid.UUID, error)
	CountLiveRoleHolders(ctx context.Context, count RoleHolderCount, now time.Time, from pgtx.ReadFrom) (int, error)
}

type membershipsPostgres struct {
	conn pgtx.Conn
}

func NewMembershipsPostgres(conn pgtx.Conn) Memberships { return &membershipsPostgres{conn: conn} }

const membershipColumns = `m.id, m.scope, m."scopeOrgId", m."scopeProjectId", m."scopeResourceType", m."scopeResourceId",
	m."actorUserId", m."actorIdentityId", m."actorGroupId", m."isActive", m.status, m."inviteEmail", m."lastInvitedAt",
	m."lastLoginAuthMethod", m."lastLoginTime", m."projectFavorites", m."createdAt", m."updatedAt"`

// membershipScopeFilter is the WHERE clause selecting one scope's rows of "memberships m".
const membershipScopeFilter = `m.scope = @scope AND m."scopeOrgId" = @scopeOrgId
	AND (@scope = 'organization' OR m."scopeProjectId" = @scopeProjectId)
	AND (@scope <> 'resource' OR (m."scopeResourceType" = @scopeResourceType AND m."scopeResourceId" = @scopeResourceId))`

func scopeArgs(scope models.Scope) pgx.NamedArgs {
	return pgx.NamedArgs{
		"scope": string(scope.Kind), "scopeOrgId": scope.OrgID, "scopeProjectId": scope.ProjectID,
		"scopeResourceType": scope.ResourceType, "scopeResourceId": scope.ResourceID,
	}
}

func membershipActorColumn(kind models.ActorKind) (string, error) {
	switch kind {
	case models.ActorUser:
		return `"actorUserId"`, nil
	case models.ActorIdentity:
		return `"actorIdentityId"`, nil
	case models.ActorGroup:
		return `"actorGroupId"`, nil
	default:
		return "", errutil.BadRequest("Unknown membership actor kind")
	}
}

func scanMembershipRecords(rows pgx.Rows) ([]models.MembershipRecord, error) {
	defer rows.Close()
	var records []models.MembershipRecord
	for rows.Next() {
		var (
			record                              models.MembershipRecord
			scope                               string
			projectID, resourceType, resourceID *string
			status                              *string
			userID, identityID, groupID         *uuid.UUID
		)
		if err := rows.Scan(&record.ID, &scope, &record.Scope.OrgID, &projectID, &resourceType, &resourceID,
			&userID, &identityID, &groupID, &record.IsActive, &status, &record.InviteEmail, &record.LastInvitedAt,
			&record.LastLoginAuthMethod, &record.LastLoginTime, &record.ProjectFavorites, &record.CreatedAt, &record.UpdatedAt); err != nil {
			return nil, err
		}
		record.Scope.Kind = models.ScopeKind(scope)
		record.Scope.ProjectID, record.Scope.ResourceType, record.Scope.ResourceID = deref(projectID), deref(resourceType), deref(resourceID)
		record.Status = deref(status)
		switch {
		case userID != nil:
			record.Actor = models.Actor{Kind: models.ActorUser, ID: *userID}
		case identityID != nil:
			record.Actor = models.Actor{Kind: models.ActorIdentity, ID: *identityID}
		case groupID != nil:
			record.Actor = models.Actor{Kind: models.ActorGroup, ID: *groupID}
		}
		records = append(records, record)
	}
	return records, rows.Err()
}

// withRoles reads the roles of the memberships on the same connection the memberships came from.
func withRoles(ctx context.Context, q interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}, records []models.MembershipRecord) ([]*models.Membership, error) {
	if len(records) == 0 {
		return nil, nil
	}
	ids := make([]uuid.UUID, len(records))
	for i, record := range records {
		ids[i] = record.ID
	}
	// Roles saved together share createdAt, so the slug breaks the tie: membership_roles.id is random, and
	// ordering by it would change which role a membership lists first every time its roles are saved.
	rows, err := q.Query(ctx, `
		SELECT mr."membershipId", mr.id, mr.role, mr."customRoleId", r.slug, r.name, r.permissions, mr."isTemporary",
			mr."temporaryMode", mr."temporaryRange", mr."temporaryAccessStartTime", mr."temporaryAccessEndTime",
			mr."createdAt", mr."updatedAt"
		FROM membership_roles mr
		LEFT JOIN roles r ON r.id = mr."customRoleId"
		WHERE mr."membershipId" = ANY(@ids)
		ORDER BY mr."createdAt" ASC, coalesce(r.slug, mr.role) ASC, mr.id ASC`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	rolesByMembership := map[uuid.UUID][]models.RoleAssignmentRecord{}
	for rows.Next() {
		var (
			membershipID         uuid.UUID
			role                 models.RoleAssignmentRecord
			slug, name           *string
			mode, temporaryRange *string
		)
		if err := rows.Scan(&membershipID, &role.ID, &role.Role, &role.CustomRoleID, &slug, &name, &role.CustomRolePermissions,
			&role.IsTemporary, &mode, &temporaryRange, &role.TemporaryAccessStartTime, &role.TemporaryAccessEndTime,
			&role.CreatedAt, &role.UpdatedAt); err != nil {
			return nil, err
		}
		role.CustomRoleSlug, role.CustomRoleName = deref(slug), deref(name)
		role.TemporaryMode, role.TemporaryRange = deref(mode), deref(temporaryRange)
		rolesByMembership[membershipID] = append(rolesByMembership[membershipID], role)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	memberships := make([]*models.Membership, len(records))
	for i, record := range records {
		record.Roles = rolesByMembership[record.ID]
		memberships[i] = models.RestoreMembership(record)
	}
	return memberships, nil
}

func (s *membershipsPostgres) query(ctx context.Context, name string, from pgtx.ReadFrom, where string, args pgx.NamedArgs) ([]*models.Membership, error) {
	reader := s.conn.Reader(from)
	rows, err := reader.Query(ctx, `SELECT `+membershipColumns+` FROM memberships m WHERE `+where+` ORDER BY m.id`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	records, err := scanMembershipRecords(rows)
	if err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	memberships, err := withRoles(ctx, reader, records)
	if err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	return memberships, nil
}

func (s *membershipsPostgres) FindByActors(ctx context.Context, scope models.Scope, actors []models.Actor, from pgtx.ReadFrom) ([]*models.Membership, error) {
	if len(actors) == 0 {
		return nil, nil
	}
	args := scopeArgs(scope)
	args["userIds"] = actorIDsOfKind(actors, models.ActorUser)
	args["identityIds"] = actorIDsOfKind(actors, models.ActorIdentity)
	args["groupIds"] = actorIDsOfKind(actors, models.ActorGroup)
	return s.query(ctx, "Find memberships by actors", from, membershipScopeFilter+`
		AND (m."actorUserId" = ANY(@userIds::uuid[]) OR m."actorIdentityId" = ANY(@identityIds::uuid[]) OR m."actorGroupId" = ANY(@groupIds::uuid[]))`, args)
}

func (s *membershipsPostgres) FindDirectInProject(ctx context.Context, orgID uuid.UUID, projectID string, actor models.Actor, from pgtx.ReadFrom) ([]*models.Membership, error) {
	column, err := membershipActorColumn(actor.Kind)
	if err != nil {
		return nil, err
	}
	return s.query(ctx, "Find direct memberships in project", from,
		`m."scopeOrgId" = @orgId AND m."scopeProjectId" = @projectId AND m.`+column+` = @actorId`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "actorId": actor.ID})
}

func (s *membershipsPostgres) FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Membership, error) {
	found, err := s.query(ctx, "Find membership by id", from, `m.id = @id`, pgx.NamedArgs{"id": id})
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func actorKindFilter(kind models.ActorKind) (string, error) {
	if kind == "" {
		return "", nil
	}
	column, err := membershipActorColumn(kind)
	if err != nil {
		return "", err
	}
	return ` AND m.` + column + ` IS NOT NULL`, nil
}

func (s *membershipsPostgres) FindByIDs(ctx context.Context, scope models.Scope, ids []uuid.UUID, actorKind models.ActorKind, from pgtx.ReadFrom) ([]*models.Membership, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	kindFilter, err := actorKindFilter(actorKind)
	if err != nil {
		return nil, err
	}
	args := scopeArgs(scope)
	args["ids"] = ids
	return s.query(ctx, "Find memberships by ids", from, membershipScopeFilter+` AND m.id = ANY(@ids)`+kindFilter, args)
}

func (s *membershipsPostgres) ListByScope(ctx context.Context, scope models.Scope, actorKind models.ActorKind, from pgtx.ReadFrom) ([]*models.Membership, error) {
	kindFilter, err := actorKindFilter(actorKind)
	if err != nil {
		return nil, err
	}
	return s.query(ctx, "List memberships by scope", from, membershipScopeFilter+kindFilter, scopeArgs(scope))
}

func emptyToNil(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (s *membershipsPostgres) insertRoles(ctx context.Context, membershipID uuid.UUID, roles []models.RoleAssignmentRecord) error {
	for _, role := range roles {
		_, err := s.conn.Writer().Exec(ctx, `
			INSERT INTO membership_roles (id, "membershipId", role, "customRoleId", "isTemporary", "temporaryMode", "temporaryRange",
				"temporaryAccessStartTime", "temporaryAccessEndTime")
			VALUES (@id, @membershipId, @role, @customRoleId, @isTemporary, @temporaryMode, @temporaryRange, @startTime, @endTime)`,
			pgx.NamedArgs{
				"id": role.ID, "membershipId": membershipID, "role": role.Role, "customRoleId": role.CustomRoleID,
				"isTemporary": role.IsTemporary, "temporaryMode": emptyToNil(role.TemporaryMode), "temporaryRange": emptyToNil(role.TemporaryRange),
				"startTime": role.TemporaryAccessStartTime, "endTime": role.TemporaryAccessEndTime,
			})
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *membershipsPostgres) Insert(ctx context.Context, membership *models.Membership) error {
	record := membership.Record()
	column, err := membershipActorColumn(record.Actor.Kind)
	if err != nil {
		return err
	}
	_, err = s.conn.Writer().Exec(ctx, `
		INSERT INTO memberships (id, scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", `+column+`,
			"isActive", status, "inviteEmail", "lastInvitedAt", "lastLoginAuthMethod", "lastLoginTime", "projectFavorites", "createdAt", "updatedAt")
		VALUES (@id, @scope, @scopeOrgId, @scopeProjectId, @scopeResourceType, @scopeResourceId, @actorId,
			@isActive, @status, @inviteEmail, @lastInvitedAt, @lastLoginAuthMethod, @lastLoginTime, @projectFavorites, @createdAt, @updatedAt)`,
		pgx.NamedArgs{
			"id": record.ID, "scope": string(record.Scope.Kind), "scopeOrgId": record.Scope.OrgID,
			"scopeProjectId": emptyToNil(record.Scope.ProjectID), "scopeResourceType": emptyToNil(record.Scope.ResourceType),
			"scopeResourceId": emptyToNil(record.Scope.ResourceID), "actorId": record.Actor.ID, "isActive": record.IsActive,
			"status": emptyToNil(record.Status), "inviteEmail": record.InviteEmail, "lastInvitedAt": record.LastInvitedAt,
			"lastLoginAuthMethod": record.LastLoginAuthMethod, "lastLoginTime": record.LastLoginTime,
			"projectFavorites": record.ProjectFavorites, "createdAt": record.CreatedAt, "updatedAt": record.UpdatedAt,
		})
	if err != nil {
		return errutil.DatabaseErr("Insert membership").WithErr(err)
	}
	if err := s.insertRoles(ctx, record.ID, record.Roles); err != nil {
		return errutil.DatabaseErr("Insert membership").WithErr(err)
	}
	return nil
}

func (s *membershipsPostgres) Save(ctx context.Context, membership *models.Membership) (*models.Membership, error) {
	record := membership.Record()
	writer := s.conn.Writer()
	rows, err := writer.Query(ctx, `UPDATE memberships m SET "isActive" = @isActive, status = @status WHERE m.id = @id RETURNING `+membershipColumns,
		pgx.NamedArgs{"id": record.ID, "isActive": record.IsActive, "status": emptyToNil(record.Status)})
	if err != nil {
		return nil, errutil.DatabaseErr("Save membership").WithErr(err)
	}
	saved, err := scanMembershipRecords(rows)
	if err != nil {
		return nil, errutil.DatabaseErr("Save membership").WithErr(err)
	}
	if len(saved) == 0 {
		return nil, errutil.DatabaseErr("Save membership").WithErrf("membership %s no longer exists", record.ID)
	}
	if membership.HasRoleChanges() {
		if _, err := writer.Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" = @id`, pgx.NamedArgs{"id": record.ID}); err != nil {
			return nil, errutil.DatabaseErr("Save membership").WithErr(err)
		}
		if err := s.insertRoles(ctx, record.ID, record.Roles); err != nil {
			return nil, errutil.DatabaseErr("Save membership").WithErr(err)
		}
	}
	stored, err := withRoles(ctx, writer, saved)
	if err != nil {
		return nil, errutil.DatabaseErr("Save membership").WithErr(err)
	}
	return stored[0], nil
}

func (s *membershipsPostgres) DeleteByIDs(ctx context.Context, ids []uuid.UUID) error {
	if len(ids) == 0 {
		return nil
	}
	// membership_roles cascade. Deleting them first would lock children before parents, the reverse of Save,
	// and deadlock against a concurrent role edit.
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": ids}); err != nil {
		return errutil.DatabaseErr("Delete memberships").WithErr(err)
	}
	return nil
}

func (s *membershipsPostgres) LockByIDs(ctx context.Context, ids []uuid.UUID) ([]uuid.UUID, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Writer().Query(ctx, `SELECT id FROM memberships WHERE id = ANY(@ids) ORDER BY id FOR UPDATE`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, errutil.DatabaseErr("Lock memberships by id").WithErr(err)
	}
	locked, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Lock memberships by id").WithErr(err)
	}
	return locked, nil
}

func (s *membershipsPostgres) CountLiveRoleHolders(ctx context.Context, count RoleHolderCount, now time.Time, from pgtx.ReadFrom) (int, error) {
	// The org is not part of a project's or resource's count: the project id already names one org.
	scopeFilter := `m.scope = 'organization' AND m."scopeOrgId" = @scopeOrgId`
	switch count.Scope.Kind {
	case models.ScopeOrganization:
	case models.ScopeProject:
		scopeFilter = `m.scope = 'project' AND m."scopeProjectId" = @scopeProjectId`
	case models.ScopeResource:
		scopeFilter = `m.scope = 'resource' AND m."scopeProjectId" = @scopeProjectId
			AND m."scopeResourceType" = @scopeResourceType AND m."scopeResourceId" = @scopeResourceId`
	}
	args := scopeArgs(count.Scope)
	args["role"] = count.Role
	args["usersOnly"] = count.Holders.UsersOnly
	args["countsTemporary"] = count.Holders.CountsUnexpiredTemporary
	args["now"] = now
	args["exclude"] = count.ExcludeMembershipIDs
	args["only"] = count.OnlyMembershipIDs
	args["hasOnly"] = count.OnlyMembershipIDs != nil
	var total int
	err := s.conn.Reader(from).QueryRow(ctx, `
		SELECT count(DISTINCT m.id) FROM memberships m
		JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m."isActive" = true AND mr.role = @role AND `+scopeFilter+`
			AND (NOT @usersOnly OR m."actorUserId" IS NOT NULL)
			AND (mr."isTemporary" = false OR (@countsTemporary AND mr."temporaryAccessEndTime" > @now))
			AND NOT (m.id = ANY(coalesce(@exclude::uuid[], '{}')))
			AND (NOT @hasOnly OR m.id = ANY(coalesce(@only::uuid[], '{}')))`, args).Scan(&total)
	if err != nil {
		return 0, errutil.DatabaseErr("Count live role holders").WithErr(err)
	}
	return total, nil
}
