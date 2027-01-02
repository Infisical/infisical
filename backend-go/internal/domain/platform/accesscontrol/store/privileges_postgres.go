package store

import (
	"context"
	"errors"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type privilegesPostgres struct {
	conn pgtx.Conn
}

func NewPrivilegesPostgres(conn pgtx.Conn) Privileges { return &privilegesPostgres{conn: conn} }

const privilegeColumns = `ap.id, ap.name, ap."isTemporary", ap."temporaryMode", ap."temporaryRange",
	ap."temporaryAccessStartTime", ap."temporaryAccessEndTime", ap.permissions, ap."actorUserId", ap."actorIdentityId",
	ap."orgId", ap."projectId", ap."folderId", ap.role, ap."grantId", ap."appliesToSubfolders", ap."createdAt", ap."updatedAt"`

// The approval listing appends its own columns after these.
func scanPrivilege(row pgx.Row, extra ...any) (*models.Privilege, error) {
	var record models.PrivilegeRecord
	var userID, identityID *uuid.UUID
	var projectID *string
	var permissions []byte
	dest := append([]any{
		&record.ID, &record.Name, &record.IsTemporary, &record.TemporaryMode, &record.TemporaryRange,
		&record.StartsAt, &record.EndsAt, &permissions, &userID, &identityID,
		&record.OrgID, &projectID, &record.FolderID, &record.Role, &record.GrantID, &record.AppliesToSubfolders,
		&record.CreatedAt, &record.UpdatedAt,
	}, extra...)
	if err := row.Scan(dest...); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	record.Permissions = permissions
	if projectID != nil {
		record.ProjectID = *projectID
	}
	if userID != nil {
		record.Holder = models.Actor{Kind: models.ActorUser, ID: *userID}
	} else if identityID != nil {
		record.Holder = models.Actor{Kind: models.ActorIdentity, ID: *identityID}
	}
	return models.RestorePrivilege(record), nil
}

func holderColumn(holder models.Actor) string {
	if holder.Kind == models.ActorIdentity {
		return `"actorIdentityId"`
	}
	return `"actorUserId"`
}

// ofHolder narrows to one holder's privileges in a project, without folder grants unless asked.
func ofHolder(projectID string, holder models.Actor, includeFolderGrants bool) (string, pgx.NamedArgs) {
	where := `ap."projectId" = @projectId AND ap.` + holderColumn(holder) + ` = @holderId`
	if !includeFolderGrants {
		where += ` AND ap."folderId" IS NULL`
	}
	return where, pgx.NamedArgs{"projectId": projectID, "holderId": holder.ID}
}

const notExpired = `NOT (ap."isTemporary" = true AND ap."temporaryAccessEndTime" <= now())`

func (s *privilegesPostgres) one(ctx context.Context, from pgtx.ReadFrom, name, where string, args pgx.NamedArgs) (*models.Privilege, error) {
	privilege, err := scanPrivilege(s.conn.Reader(from).QueryRow(ctx,
		`SELECT `+privilegeColumns+` FROM additional_privileges ap WHERE `+where+` LIMIT 1`, args))
	if err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	return privilege, nil
}

func (s *privilegesPostgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Privilege, error) {
	return s.one(ctx, pgtx.Replica, "FindPrivilegeById", `ap.id = @id`, pgx.NamedArgs{"id": id})
}

func (s *privilegesPostgres) FindByNameInProject(ctx context.Context, projectID, name string) (*models.Privilege, error) {
	return s.one(ctx, pgtx.Replica, "FindPrivilegeByNameInProject", `ap."projectId" = @projectId AND ap.name = @name`,
		pgx.NamedArgs{"projectId": projectID, "name": name})
}

func (s *privilegesPostgres) FindForHolderByID(ctx context.Context, projectID string, holder models.Actor, id uuid.UUID, from pgtx.ReadFrom) (*models.Privilege, error) {
	where, args := ofHolder(projectID, holder, false)
	args["id"] = id
	return s.one(ctx, from, "FindPrivilegeForActor", where+` AND ap.id = @id`, args)
}

func (s *privilegesPostgres) FindForHolderByName(ctx context.Context, projectID string, holder models.Actor, name string, includeFolderGrants bool) (*models.Privilege, error) {
	where, args := ofHolder(projectID, holder, includeFolderGrants)
	args["name"] = name
	return s.one(ctx, pgtx.Replica, "FindPrivilegeForActor", where+` AND ap.name = @name`, args)
}

func (s *privilegesPostgres) ListForHolder(ctx context.Context, projectID string, holder models.Actor) ([]*models.Privilege, error) {
	where, args := ofHolder(projectID, holder, false)
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+privilegeColumns+` FROM additional_privileges ap WHERE `+where, args)
	if err != nil {
		return nil, errutil.DatabaseErr("ListPrivilegesForActor").WithErr(err)
	}
	defer rows.Close()
	var privileges []*models.Privilege
	for rows.Next() {
		privilege, err := scanPrivilege(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("ListPrivilegesForActor").WithErr(err)
		}
		privileges = append(privileges, privilege)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("ListPrivilegesForActor").WithErr(err)
	}
	return privileges, nil
}

func (s *privilegesPostgres) CountForHolder(ctx context.Context, projectID string, holder models.Actor, from pgtx.ReadFrom) (int, error) {
	where, args := ofHolder(projectID, holder, false)
	var count int
	err := s.conn.Reader(from).QueryRow(ctx, `SELECT count(*) FROM additional_privileges ap WHERE `+where+` AND `+notExpired, args).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("CountPrivilegesForActor").WithErr(err)
	}
	return count, nil
}

func (s *privilegesPostgres) FindUserIDsWithActivePrivilege(ctx context.Context, projectID string, userIDs []uuid.UUID) (map[uuid.UUID]bool, error) {
	holders := map[uuid.UUID]bool{}
	if len(userIDs) == 0 {
		return holders, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT DISTINCT ap."actorUserId" FROM additional_privileges ap
		WHERE ap."projectId" = @projectId AND ap."actorUserId" = ANY(@userIds) AND ap."folderId" IS NULL AND `+notExpired,
		pgx.NamedArgs{"projectId": projectID, "userIds": userIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("FindUserIdsWithActivePrivilege").WithErr(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("FindUserIdsWithActivePrivilege").WithErr(err)
	}
	for _, id := range ids {
		holders[id] = true
	}
	return holders, nil
}

const secretAccessPolicyType = "secret-access"

func (s *privilegesPostgres) ListForHolderWithApproval(ctx context.Context, projectID string, holder models.Actor) ([]PrivilegeWithApproval, error) {
	const name = "ListPrivilegesWithApprovalStatus"
	reader := s.conn.Reader(pgtx.Replica)
	where, args := ofHolder(projectID, holder, false)
	args["type"] = secretAccessPolicyType
	rows, err := reader.Query(ctx, `
		SELECT `+privilegeColumns+`, ar.id, ar."policyId"
		FROM additional_privileges ap
		LEFT JOIN approval_request_grants g ON ap."grantId" = g.id
		LEFT JOIN approval_requests ar ON g."requestId" = ar.id AND ar.type = @type
		WHERE `+where, args)
	if err != nil {
		return nil, errutil.DatabaseErr(name).WithErr(err)
	}
	defer rows.Close()
	var listed []PrivilegeWithApproval
	var policyOf []*uuid.UUID
	var policyIDs []uuid.UUID
	for rows.Next() {
		var requestID, policyID *uuid.UUID
		privilege, err := scanPrivilege(rows, &requestID, &policyID)
		if err != nil {
			return nil, errutil.DatabaseErr(name).WithErr(err)
		}
		listed = append(listed, PrivilegeWithApproval{
			Privilege: privilege,
			Approval:  PrivilegeApproval{IsLinked: requestID != nil, RequestID: requestID, PolicyApproverUserIDs: []uuid.UUID{}},
		})
		policyOf = append(policyOf, policyID)
		if policyID != nil && !slices.Contains(policyIDs, *policyID) {
			policyIDs = append(policyIDs, *policyID)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr(name).WithErr(err)
	}
	if len(policyIDs) == 0 {
		return listed, nil
	}

	// An approver is named directly or through a group.
	approverRows, err := reader.Query(ctx, `
		SELECT st."policyId", coalesce(a."userId", ugm."userId")
		FROM approval_policy_steps st
		JOIN approval_policy_step_approvers a ON st.id = a."policyStepId"
		LEFT JOIN user_group_membership ugm ON a."groupId" = ugm."groupId"
		WHERE st."policyId" = ANY(@policyIds)`, pgx.NamedArgs{"policyIds": policyIDs})
	if err != nil {
		return nil, errutil.DatabaseErr(name).WithErr(err)
	}
	defer approverRows.Close()
	approvers := map[uuid.UUID][]uuid.UUID{}
	for approverRows.Next() {
		var policyID uuid.UUID
		var userID *uuid.UUID
		if err := approverRows.Scan(&policyID, &userID); err != nil {
			return nil, errutil.DatabaseErr(name).WithErr(err)
		}
		if userID != nil && !slices.Contains(approvers[policyID], *userID) {
			approvers[policyID] = append(approvers[policyID], *userID)
		}
	}
	if err := approverRows.Err(); err != nil {
		return nil, errutil.DatabaseErr(name).WithErr(err)
	}
	for i, policyID := range policyOf {
		if policyID != nil && approvers[*policyID] != nil {
			listed[i].Approval.PolicyApproverUserIDs = approvers[*policyID]
		}
	}
	return listed, nil
}

func (s *privilegesPostgres) IsLinkedToAccessApproval(ctx context.Context, id uuid.UUID) (bool, error) {
	var linked bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM additional_privileges ap
			JOIN approval_request_grants g ON ap."grantId" = g.id
			JOIN approval_requests ar ON g."requestId" = ar.id
			WHERE ap.id = @id AND ar.type = @type
		)`, pgx.NamedArgs{"id": id, "type": secretAccessPolicyType}).Scan(&linked)
	if err != nil {
		return false, errutil.DatabaseErr("IsPrivilegeLinkedToAccessApproval").WithErr(err)
	}
	return linked, nil
}

func privilegeArgs(record models.PrivilegeRecord) pgx.NamedArgs {
	args := pgx.NamedArgs{
		"id": record.ID, "name": record.Name, "isTemporary": record.IsTemporary, "temporaryMode": record.TemporaryMode,
		"temporaryRange": record.TemporaryRange, "startsAt": record.StartsAt, "endsAt": record.EndsAt,
		"permissions": string(record.Permissions), "userId": nil, "identityId": nil, "orgId": record.OrgID,
		"projectId": nil, "folderId": record.FolderID, "role": record.Role, "grantId": record.GrantID,
		"appliesToSubfolders": record.AppliesToSubfolders,
	}
	if len(record.Permissions) == 0 {
		args["permissions"] = "[]"
	}
	if record.ProjectID != "" {
		args["projectId"] = record.ProjectID
	}
	if record.Holder.Kind == models.ActorIdentity {
		args["identityId"] = record.Holder.ID
	} else {
		args["userId"] = record.Holder.ID
	}
	return args
}

func (s *privilegesPostgres) Insert(ctx context.Context, privilege *models.Privilege) (*models.Privilege, error) {
	stored, err := scanPrivilege(s.conn.Writer().QueryRow(ctx, `
		INSERT INTO additional_privileges AS ap (id, name, "isTemporary", "temporaryMode", "temporaryRange",
			"temporaryAccessStartTime", "temporaryAccessEndTime", permissions, "actorUserId", "actorIdentityId",
			"orgId", "projectId", "folderId", role, "grantId", "appliesToSubfolders")
		VALUES (@id, @name, @isTemporary, @temporaryMode, @temporaryRange, @startsAt, @endsAt, @permissions::jsonb,
			@userId, @identityId, @orgId, @projectId, @folderId, @role, @grantId, @appliesToSubfolders)
		RETURNING `+privilegeColumns, privilegeArgs(privilege.Record())))
	if err != nil {
		return nil, errutil.DatabaseErr("CreatePrivilege").WithErr(err)
	}
	return stored, nil
}

func (s *privilegesPostgres) Save(ctx context.Context, privilege *models.Privilege) (*models.Privilege, error) {
	stored, err := scanPrivilege(s.conn.Writer().QueryRow(ctx, `
		UPDATE additional_privileges AS ap SET name = @name, "isTemporary" = @isTemporary, "temporaryMode" = @temporaryMode,
			"temporaryRange" = @temporaryRange, "temporaryAccessStartTime" = @startsAt, "temporaryAccessEndTime" = @endsAt,
			permissions = @permissions::jsonb, "actorUserId" = @userId, "actorIdentityId" = @identityId, "orgId" = @orgId,
			"projectId" = @projectId, "folderId" = @folderId, role = @role, "grantId" = @grantId,
			"appliesToSubfolders" = @appliesToSubfolders
		WHERE ap.id = @id RETURNING `+privilegeColumns, privilegeArgs(privilege.Record())))
	if err != nil {
		return nil, errutil.DatabaseErr("UpdatePrivilege").WithErr(err)
	}
	if stored == nil {
		return nil, errutil.DatabaseErr("UpdatePrivilege").WithErrf("privilege %s no longer exists", privilege.ID())
	}
	return stored, nil
}

func (s *privilegesPostgres) DeleteByID(ctx context.Context, id uuid.UUID) (*models.Privilege, error) {
	deleted, err := scanPrivilege(s.conn.Writer().QueryRow(ctx,
		`DELETE FROM additional_privileges AS ap WHERE ap.id = @id RETURNING `+privilegeColumns, pgx.NamedArgs{"id": id}))
	if err != nil {
		return nil, errutil.DatabaseErr("DeletePrivilege").WithErr(err)
	}
	return deleted, nil
}

func (s *privilegesPostgres) DeleteForHolderInScope(ctx context.Context, scope models.Scope, holder models.Actor) (DeletedPrivileges, error) {
	if holder.Kind == models.ActorGroup || scope.Kind == models.ScopeResource {
		return DeletedPrivileges{}, nil
	}
	where, args := `"orgId" = @orgId AND "projectId" IS NULL`, pgx.NamedArgs{"orgId": scope.OrgID, "holderId": holder.ID}
	if scope.Kind == models.ScopeProject {
		where, args = `"projectId" = @projectId`, pgx.NamedArgs{"projectId": scope.ProjectID, "holderId": holder.ID}
	}
	rows, err := s.conn.Writer().Query(ctx,
		`DELETE FROM additional_privileges WHERE `+holderColumn(holder)+` = @holderId AND `+where+` RETURNING "grantId"`, args)
	if err != nil {
		return DeletedPrivileges{}, errutil.DatabaseErr("DeletePrivilegesForActorInScope").WithErr(err)
	}
	grantIDs, err := pgx.CollectRows(rows, pgx.RowTo[*uuid.UUID])
	if err != nil {
		return DeletedPrivileges{}, errutil.DatabaseErr("DeletePrivilegesForActorInScope").WithErr(err)
	}
	deleted := DeletedPrivileges{Count: len(grantIDs)}
	for _, grantID := range grantIDs {
		if grantID != nil {
			deleted.GrantIDs = append(deleted.GrantIDs, *grantID)
		}
	}
	return deleted, nil
}
