package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	onePolicyPerScopeIndex = "approval_policies_pam_access_scope_unique"
	envelopeVersion        = 1
)

type policyStore struct {
	conn pgtx.Conn
}

// NewPolicyStore returns the PolicyStore backed by approval_policies and its step, approver and bypasser tables.
func NewPolicyStore(conn pgtx.Conn) PolicyStore { return &policyStore{conn: conn} }

const policyColumns = `id::text AS id, "projectId", "organizationId"::text AS "organizationId", type, name, "isActive",
	"maxRequestTtl", conditions, constraints, "bypassForMachineIdentities", "enforcementLevel", "scopeType",
	"scopeId"::text AS "scopeId", "createdAt", "updatedAt"`

type policyRow struct {
	ID                         string          `db:"id"`
	ProjectID                  string          `db:"projectId"`
	OrganizationID             string          `db:"organizationId"`
	Type                       string          `db:"type"`
	Name                       string          `db:"name"`
	IsActive                   *bool           `db:"isActive"`
	MaxRequestTTL              *string         `db:"maxRequestTtl"`
	Conditions                 json.RawMessage `db:"conditions"`
	Constraints                json.RawMessage `db:"constraints"`
	BypassForMachineIdentities *bool           `db:"bypassForMachineIdentities"`
	EnforcementLevel           string          `db:"enforcementLevel"`
	ScopeType                  *string         `db:"scopeType"`
	ScopeID                    *string         `db:"scopeId"`
	CreatedAt                  time.Time       `db:"createdAt"`
	UpdatedAt                  time.Time       `db:"updatedAt"`
}

type approverRow struct {
	OwnerID string  `db:"ownerId"`
	UserID  *string `db:"userId"`
	GroupID *string `db:"groupId"`
}

func policyErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query approval policies").WithErrf("approvals.%s: %w", op, err)
}

// wrap and unwrap handle the {version, <key>: value} envelope the jsonb columns hold.
func wrap(key string, value json.RawMessage) ([]byte, error) {
	if len(value) == 0 {
		value = json.RawMessage("null")
	}
	return json.Marshal(map[string]any{"version": envelopeVersion, key: value})
}

func unwrap(key string, envelope json.RawMessage) json.RawMessage {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(envelope, &fields); err != nil {
		return nil
	}
	return fields[key]
}

func (s *policyStore) query(ctx context.Context, q pg.Querier, op, where string, args pgx.NamedArgs) ([]*models.Policy, error) {
	rows, err := q.Query(ctx, `SELECT `+policyColumns+` FROM approval_policies `+where, args)
	if err != nil {
		return nil, policyErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[policyRow])
	if err != nil {
		return nil, policyErr(op, err)
	}
	policies, err := withPolicyRelations(ctx, q, found)
	if err != nil {
		return nil, policyErr(op, err)
	}
	return policies, nil
}

func first[T any](items []*T, err error) (*T, error) {
	if err != nil || len(items) == 0 {
		return nil, err
	}
	return items[0], nil
}

func withPolicyRelations(ctx context.Context, q pg.Querier, rows []policyRow) ([]*models.Policy, error) {
	if len(rows) == 0 {
		return []*models.Policy{}, nil
	}
	ids := make([]string, len(rows))
	for i := range rows {
		row := &rows[i]
		ids[i] = row.ID
	}

	type stepRow struct {
		ID                string  `db:"id"`
		PolicyID          string  `db:"policyId"`
		Name              *string `db:"name"`
		RequiredApprovals int     `db:"requiredApprovals"`
		NotifyApprovers   *bool   `db:"notifyApprovers"`
	}
	stepRows, err := q.Query(ctx, `SELECT id::text AS id, "policyId"::text AS "policyId", name, "requiredApprovals", "notifyApprovers"
		FROM approval_policy_steps WHERE "policyId" = ANY(@ids::uuid[]) ORDER BY "stepNumber" ASC`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, err
	}
	steps, err := pgx.CollectRows(stepRows, pgx.RowToStructByName[stepRow])
	if err != nil {
		return nil, err
	}
	stepIDs := make([]string, len(steps))
	for i, step := range steps {
		stepIDs[i] = step.ID
	}
	approversByStep, err := approversByOwner(ctx, q, `SELECT "policyStepId"::text AS "ownerId", "userId"::text AS "userId", "groupId"::text AS "groupId"
		FROM approval_policy_step_approvers WHERE "policyStepId" = ANY(@ids::uuid[]) ORDER BY id`, stepIDs)
	if err != nil {
		return nil, err
	}
	bypassersByPolicy, err := approversByOwner(ctx, q, `SELECT "policyId"::text AS "ownerId", "userId"::text AS "userId", "groupId"::text AS "groupId"
		FROM approval_policy_bypassers WHERE "policyId" = ANY(@ids::uuid[]) ORDER BY "createdAt", id`, ids)
	if err != nil {
		return nil, err
	}

	stepsByPolicy := map[string][]models.PolicyStep{}
	for _, step := range steps {
		approvers := approversByStep[step.ID]
		if approvers == nil {
			approvers = []models.Approver{}
		}
		stepsByPolicy[step.PolicyID] = append(stepsByPolicy[step.PolicyID], models.PolicyStep{
			Name: step.Name, RequiredApprovals: step.RequiredApprovals, NotifyApprovers: step.NotifyApprovers, Approvers: approvers,
		})
	}

	policies := make([]*models.Policy, len(rows))
	for i := range rows {
		row := &rows[i]
		policies[i] = models.RestorePolicy(&models.PolicyRecord{
			ID: row.ID, ProjectID: row.ProjectID, OrganizationID: row.OrganizationID, Type: row.Type, Name: row.Name,
			IsActive: row.IsActive, MaxRequestTTL: row.MaxRequestTTL,
			Conditions:                 unwrap("conditions", row.Conditions),
			Constraints:                unwrap("constraints", row.Constraints),
			BypassForMachineIdentities: row.BypassForMachineIdentities != nil && *row.BypassForMachineIdentities,
			EnforcementLevel:           models.EnforcementLevel(row.EnforcementLevel),
			ScopeType:                  row.ScopeType, ScopeID: row.ScopeID, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
			Steps: stepsByPolicy[row.ID], Bypassers: bypassersByPolicy[row.ID],
		})
	}
	return policies, nil
}

func approversByOwner(ctx context.Context, q pg.Querier, sql string, ownerIDs []string) (map[string][]models.Approver, error) {
	byOwner := map[string][]models.Approver{}
	if len(ownerIDs) == 0 {
		return byOwner, nil
	}
	rows, err := q.Query(ctx, sql, pgx.NamedArgs{"ids": ownerIDs})
	if err != nil {
		return nil, err
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[approverRow])
	if err != nil {
		return nil, err
	}
	for _, row := range found {
		approver, err := models.ApproverFromColumns(row.UserID, row.GroupID)
		if err != nil {
			return nil, err
		}
		byOwner[row.OwnerID] = append(byOwner[row.OwnerID], approver)
	}
	return byOwner, nil
}

func scopeClause(scope ScopeFilter, args pgx.NamedArgs) string {
	switch {
	case scope.Any:
		return ""
	case scope.Type == nil:
		return ` AND "scopeType" IS NULL`
	case scope.ID == nil:
		args["scopeType"] = *scope.Type
		return ` AND "scopeType" = @scopeType`
	default:
		args["scopeType"] = *scope.Type
		args["scopeId"] = *scope.ID
		return ` AND "scopeType" = @scopeType AND "scopeId" = @scopeId::uuid`
	}
}

func (s *policyStore) FindByID(ctx context.Context, id string) (*models.Policy, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Replica), "PolicyStore.FindByID", `WHERE id = @id::uuid`, pgx.NamedArgs{"id": id}))
}

func (s *policyStore) FindByIDForUpdate(ctx context.Context, id string) (*models.Policy, error) {
	return first(s.query(ctx, s.conn.Writer(), "PolicyStore.FindByIDForUpdate", `WHERE id = @id::uuid FOR UPDATE`, pgx.NamedArgs{"id": id}))
}

func (s *policyStore) FindByIDForShare(ctx context.Context, id string) (*models.Policy, error) {
	return first(s.query(ctx, s.conn.Writer(), "PolicyStore.FindByIDForShare", `WHERE id = @id::uuid FOR SHARE`, pgx.NamedArgs{"id": id}))
}

func (s *policyStore) ListByScope(ctx context.Context, filter PolicyFilter) ([]*models.Policy, error) {
	args := pgx.NamedArgs{"type": filter.Type, "projectId": filter.ProjectID}
	where := `WHERE type = @type AND "projectId" = @projectId` + scopeClause(filter.Scope, args) + ` ORDER BY id ASC`
	read := pgtx.Replica
	if filter.Primary {
		read = pgtx.Primary
	}
	return s.query(ctx, s.conn.Reader(read), "PolicyStore.ListByScope", where, args)
}

func (s *policyStore) FindOneInScope(ctx context.Context, policyType string, scopeType, scopeID *string) (*models.Policy, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Replica), "PolicyStore.FindOneInScope",
		`WHERE type = @type AND "scopeType" IS NOT DISTINCT FROM @scopeType AND "scopeId" IS NOT DISTINCT FROM @scopeId::uuid LIMIT 1`,
		pgx.NamedArgs{"type": policyType, "scopeType": scopeType, "scopeId": scopeID}))
}

func (s *policyStore) ListByIDs(ctx context.Context, ids []string) ([]*models.Policy, error) {
	if len(ids) == 0 {
		return []*models.Policy{}, nil
	}
	return s.query(ctx, s.conn.Reader(pgtx.Replica), "PolicyStore.ListByIDs", `WHERE id = ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
}

func (s *policyStore) ListInScopes(ctx context.Context, policyType, scopeType string, scopeIDs []string) ([]*models.Policy, error) {
	if len(scopeIDs) == 0 {
		return []*models.Policy{}, nil
	}
	return s.query(ctx, s.conn.Reader(pgtx.Replica), "PolicyStore.ListInScopes",
		`WHERE type = @type AND "scopeType" = @scopeType AND "scopeId" = ANY(@scopeIds::uuid[]) ORDER BY id ASC`,
		pgx.NamedArgs{"type": policyType, "scopeType": scopeType, "scopeIds": scopeIDs})
}

func (s *policyStore) ListRequestableScopes(ctx context.Context, policyType, scopeType string, scopeIDs []string) ([]RequestableScope, error) {
	const op = "PolicyStore.ListRequestableScopes"
	out := []RequestableScope{}
	if len(scopeIDs) == 0 {
		return out, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT p."scopeId", bool_or(EXISTS (
			SELECT 1 FROM approval_policy_steps s
			INNER JOIN approval_policy_step_approvers sa ON sa."policyStepId" = s.id
			WHERE s."policyId" = p.id))
		FROM approval_policies p
		WHERE p.type = @type AND p."scopeType" = @scopeType AND p."scopeId" = ANY(@scopeIds::uuid[])
		  AND (EXISTS (
			SELECT 1 FROM approval_policy_steps s
			INNER JOIN approval_policy_step_approvers sa ON sa."policyStepId" = s.id
			WHERE s."policyId" = p.id)
		  OR EXISTS (SELECT 1 FROM approval_policy_auto_approval_rules r WHERE r."policyId" = p.id))
		GROUP BY p."scopeId"`,
		pgx.NamedArgs{"type": policyType, "scopeType": scopeType, "scopeIds": scopeIDs})
	if err != nil {
		return nil, policyErr(op, err)
	}
	defer rows.Close()
	for rows.Next() {
		var scopeID *string
		var hasApprovers *bool
		if err := rows.Scan(&scopeID, &hasApprovers); err != nil {
			return nil, policyErr(op, err)
		}
		if scopeID != nil {
			out = append(out, RequestableScope{ScopeID: *scopeID, HasApprovers: hasApprovers != nil && *hasApprovers})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, policyErr(op, err)
	}
	return out, nil
}

func (s *policyStore) DeleteInScope(ctx context.Context, policyType *string, scopeType, scopeID string) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM approval_policies
		WHERE "scopeType" = @scopeType AND "scopeId" = @scopeId::uuid AND (@type::text IS NULL OR type = @type::text)`,
		pgx.NamedArgs{"type": policyType, "scopeType": scopeType, "scopeId": scopeID})
	if err != nil {
		return policyErr("PolicyStore.DeleteInScope", err)
	}
	return nil
}

// subjectPolicies selects the ids of a project's policies, narrowed to a scope type and then a scope only when set.
const subjectPolicies = `SELECT p.id FROM approval_policies p WHERE p."projectId" = @projectId::text
	AND (@scopeType::text IS NULL OR (p."scopeType" = @scopeType::text AND (@scopeId::uuid IS NULL OR p."scopeId" = @scopeId::uuid)))`

func subjectArgs(filter ApproverSubjectFilter) (string, pgx.NamedArgs) {
	args := pgx.NamedArgs{"projectId": filter.ProjectID, "scopeType": filter.ScopeType, "scopeId": filter.ScopeID}
	if filter.UserID != nil {
		args["subjectId"] = *filter.UserID
		return `"userId" = @subjectId::uuid`, args
	}
	args["subjectId"] = filter.GroupID
	return `"groupId" = @subjectId::uuid`, args
}

func (s *policyStore) RemoveStepApprover(ctx context.Context, filter ApproverSubjectFilter) error {
	if filter.UserID == nil && filter.GroupID == nil {
		return nil
	}
	subject, args := subjectArgs(filter)
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM approval_policy_step_approvers WHERE `+subject+`
		AND "policyStepId" IN (SELECT s.id FROM approval_policy_steps s WHERE s."policyId" IN (`+subjectPolicies+`))`, args)
	if err != nil {
		return policyErr("PolicyStore.RemoveStepApprover", err)
	}
	return nil
}

func (s *policyStore) RemoveBypasser(ctx context.Context, filter ApproverSubjectFilter) error {
	if filter.UserID == nil && filter.GroupID == nil {
		return nil
	}
	subject, args := subjectArgs(filter)
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM approval_policy_bypassers WHERE `+subject+`
		AND "policyId" IN (`+subjectPolicies+`)`, args)
	if err != nil {
		return policyErr("PolicyStore.RemoveBypasser", err)
	}
	return nil
}

func (s *policyStore) RemoveUserStepApprovers(ctx context.Context, users UsersInScopeTypes, projectIDs []string) error {
	if len(projectIDs) == 0 || len(users.UserIDs) == 0 || len(users.ScopeTypes) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM approval_policy_step_approvers
		WHERE "userId" = ANY(@userIds::uuid[]) AND "policyStepId" IN (
			SELECT s.id FROM approval_policies p INNER JOIN approval_policy_steps s ON s."policyId" = p.id
			WHERE p."projectId" = ANY(@projectIds::text[]) AND p."scopeType" = ANY(@scopeTypes::text[]))`,
		pgx.NamedArgs{"userIds": users.UserIDs, "projectIds": projectIDs, "scopeTypes": users.ScopeTypes})
	if err != nil {
		return policyErr("PolicyStore.RemoveUserStepApprovers", err)
	}
	return nil
}

func (s *policyStore) RemoveUsersInOrgs(ctx context.Context, users UsersInScopeTypes, orgIDs []string) error {
	const op = "PolicyStore.RemoveUsersInOrgs"
	if len(orgIDs) == 0 || len(users.UserIDs) == 0 || len(users.ScopeTypes) == 0 {
		return nil
	}
	// The orgs' projects are selected in SQL, pending deletion included: a big org's project ids would not fit as binds.
	const orgPolicies = `SELECT p.id FROM approval_policies p
		WHERE p."projectId" IN (SELECT id FROM projects WHERE "orgId" = ANY(@orgIds::uuid[])) AND p."scopeType" = ANY(@scopeTypes::text[])`
	args := pgx.NamedArgs{"userIds": users.UserIDs, "orgIds": orgIDs, "scopeTypes": users.ScopeTypes}
	w := s.conn.Writer()
	if _, err := w.Exec(ctx, `DELETE FROM approval_policy_step_approvers WHERE "userId" = ANY(@userIds::uuid[])
		AND "policyStepId" IN (SELECT s.id FROM approval_policy_steps s WHERE s."policyId" IN (`+orgPolicies+`))`, args); err != nil {
		return policyErr(op, err)
	}
	if _, err := w.Exec(ctx, `DELETE FROM approval_policy_bypassers WHERE "userId" = ANY(@userIds::uuid[])
		AND "policyId" IN (`+orgPolicies+`)`, args); err != nil {
		return policyErr(op, err)
	}
	return nil
}

func rowArgs(rec *models.PolicyRecord) (pgx.NamedArgs, error) {
	conditions, err := wrap("conditions", rec.Conditions)
	if err != nil {
		return nil, err
	}
	constraints, err := wrap("constraints", rec.Constraints)
	if err != nil {
		return nil, err
	}
	return pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "maxRequestTtl": rec.MaxRequestTTL, "conditions": conditions, "constraints": constraints,
		"bypassForMachineIdentities": rec.BypassForMachineIdentities, "enforcementLevel": string(rec.EnforcementLevel),
	}, nil
}

func (s *policyStore) Create(ctx context.Context, policy *models.Policy) (*models.Policy, error) {
	const op = "PolicyStore.Create"
	rec := policy.Record()
	args, err := rowArgs(&rec)
	if err != nil {
		return nil, policyErr(op, err)
	}
	args["projectId"], args["organizationId"], args["type"] = rec.ProjectID, rec.OrganizationID, rec.Type
	args["scopeType"], args["scopeId"] = rec.ScopeType, rec.ScopeID
	w := s.conn.Writer()
	_, err = w.Exec(ctx, `INSERT INTO approval_policies (id, "projectId", "organizationId", type, "scopeType", "scopeId", name,
			"maxRequestTtl", conditions, constraints, "bypassForMachineIdentities", "enforcementLevel")
		VALUES (@id::uuid, @projectId, @organizationId::uuid, @type, @scopeType, @scopeId::uuid, @name,
			@maxRequestTtl, @conditions::jsonb, @constraints::jsonb, @bypassForMachineIdentities, @enforcementLevel)`, args)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == onePolicyPerScopeIndex {
			return nil, errutil.BadRequest("An approval policy already governs this scope. Update it instead of creating another.").WithErr(err)
		}
		return nil, policyErr(op, err)
	}
	if err := writePolicySteps(ctx, w, rec.ID, rec.Steps); err != nil {
		return nil, policyErr(op, err)
	}
	if err := writePolicyBypassers(ctx, w, rec.ID, rec.Bypassers); err != nil {
		return nil, policyErr(op, err)
	}
	return first(s.query(ctx, w, op, `WHERE id = @id::uuid`, pgx.NamedArgs{"id": rec.ID}))
}

func (s *policyStore) Save(ctx context.Context, policy *models.Policy) (*models.Policy, error) {
	const op = "PolicyStore.Save"
	rec := policy.Record()
	changes := policy.PendingChanges()
	w := s.conn.Writer()
	if changes.Row {
		args, err := rowArgs(&rec)
		if err != nil {
			return nil, policyErr(op, err)
		}
		if _, err := w.Exec(ctx, `UPDATE approval_policies SET name = @name, "maxRequestTtl" = @maxRequestTtl,
				conditions = @conditions::jsonb, constraints = @constraints::jsonb,
				"bypassForMachineIdentities" = @bypassForMachineIdentities, "enforcementLevel" = @enforcementLevel
			WHERE id = @id::uuid`, args); err != nil {
			return nil, policyErr(op, err)
		}
	}
	if changes.Steps {
		if _, err := w.Exec(ctx, `DELETE FROM approval_policy_steps WHERE "policyId" = @id::uuid`, pgx.NamedArgs{"id": rec.ID}); err != nil {
			return nil, policyErr(op, err)
		}
		if err := writePolicySteps(ctx, w, rec.ID, rec.Steps); err != nil {
			return nil, policyErr(op, err)
		}
	}
	if changes.Bypassers {
		if _, err := w.Exec(ctx, `DELETE FROM approval_policy_bypassers WHERE "policyId" = @id::uuid`, pgx.NamedArgs{"id": rec.ID}); err != nil {
			return nil, policyErr(op, err)
		}
		if err := writePolicyBypassers(ctx, w, rec.ID, rec.Bypassers); err != nil {
			return nil, policyErr(op, err)
		}
	}
	return first(s.query(ctx, w, op, `WHERE id = @id::uuid`, pgx.NamedArgs{"id": rec.ID}))
}

func (s *policyStore) DeleteByID(ctx context.Context, id string) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM approval_policies WHERE id = @id::uuid`, pgx.NamedArgs{"id": id}); err != nil {
		return policyErr("PolicyStore.DeleteByID", err)
	}
	return nil
}

func writePolicySteps(ctx context.Context, w pg.Querier, policyID string, steps []models.PolicyStep) error {
	for index, step := range steps {
		var stepID string
		err := w.QueryRow(ctx, `INSERT INTO approval_policy_steps ("policyId", "stepNumber", name, "requiredApprovals", "notifyApprovers")
			VALUES (@policyId::uuid, @stepNumber, @name, @requiredApprovals, @notifyApprovers) RETURNING id::text`,
			pgx.NamedArgs{"policyId": policyID, "stepNumber": index + 1, "name": step.Name,
				"requiredApprovals": step.RequiredApprovals, "notifyApprovers": step.NotifyApprovers}).Scan(&stepID)
		if err != nil {
			return err
		}
		if err := insertApprovers(ctx, w, "approval_policy_step_approvers", "policyStepId", []string{stepID}, [][]models.Approver{step.Approvers}); err != nil {
			return err
		}
	}
	return nil
}

func writePolicyBypassers(ctx context.Context, w pg.Querier, policyID string, bypassers []models.Approver) error {
	return insertApprovers(ctx, w, "approval_policy_bypassers", "policyId", []string{policyID}, [][]models.Approver{bypassers})
}

// insertApprovers writes each owner's approvers as userId/groupId rows in one statement. table and
// ownerColumn are constants chosen by the caller, never input.
func insertApprovers(ctx context.Context, w pg.Querier, table, ownerColumn string, ownerIDs []string, approvers [][]models.Approver) error {
	var owners []string
	var userIDs, groupIDs []*string
	for i, list := range approvers {
		for _, approver := range list {
			userID, groupID := approver.Columns()
			owners = append(owners, ownerIDs[i])
			userIDs = append(userIDs, userID)
			groupIDs = append(groupIDs, groupID)
		}
	}
	if len(owners) == 0 {
		return nil
	}
	_, err := w.Exec(ctx, `INSERT INTO `+table+` ("`+ownerColumn+`", "userId", "groupId")
		SELECT * FROM unnest(@owners::uuid[], @userIds::uuid[], @groupIds::uuid[])`,
		pgx.NamedArgs{"owners": owners, "userIds": userIDs, "groupIds": groupIDs})
	return err
}
