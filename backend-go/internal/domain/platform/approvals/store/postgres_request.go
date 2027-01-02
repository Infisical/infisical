package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type requestStore struct {
	conn pgtx.Conn
}

// NewRequestStore returns the RequestStore backed by approval_requests and its step, approver and decision tables.
func NewRequestStore(conn pgtx.Conn) RequestStore { return &requestStore{conn: conn} }

const requestColumns = `id::text AS id, "projectId", "organizationId"::text AS "organizationId", "policyId"::text AS "policyId",
	"requesterId"::text AS "requesterId", "machineIdentityId"::text AS "machineIdentityId", "requesterName", "requesterEmail",
	type, status, justification, "currentStep", "requestData", "expiresAt", "scopeType", "scopeId"::text AS "scopeId",
	"autoApprovedAt", "autoApprovalEvidence", "createdAt", "updatedAt"`

type requestRow struct {
	ID                   string          `db:"id"`
	ProjectID            string          `db:"projectId"`
	OrganizationID       string          `db:"organizationId"`
	PolicyID             *string         `db:"policyId"`
	RequesterID          *string         `db:"requesterId"`
	MachineIdentityID    *string         `db:"machineIdentityId"`
	RequesterName        string          `db:"requesterName"`
	RequesterEmail       string          `db:"requesterEmail"`
	Type                 string          `db:"type"`
	Status               string          `db:"status"`
	Justification        *string         `db:"justification"`
	CurrentStep          int             `db:"currentStep"`
	RequestData          json.RawMessage `db:"requestData"`
	ExpiresAt            *time.Time      `db:"expiresAt"`
	ScopeType            *string         `db:"scopeType"`
	ScopeID              *string         `db:"scopeId"`
	AutoApprovedAt       *time.Time      `db:"autoApprovedAt"`
	AutoApprovalEvidence json.RawMessage `db:"autoApprovalEvidence"`
	CreatedAt            time.Time       `db:"createdAt"`
	UpdatedAt            time.Time       `db:"updatedAt"`
}

func requestErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query approval requests").WithErrf("approvals.%s: %w", op, err)
}

// query runs sql, which must return requestColumns, and loads each request's steps.
func (s *requestStore) query(ctx context.Context, q pg.Querier, op, sql string, args pgx.NamedArgs) ([]*models.Request, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, requestErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[requestRow])
	if err != nil {
		return nil, requestErr(op, err)
	}
	requests, err := withRequestSteps(ctx, q, found)
	if err != nil {
		return nil, requestErr(op, err)
	}
	return requests, nil
}

func (s *requestStore) selectWhere(ctx context.Context, q pg.Querier, op, where string, args pgx.NamedArgs) ([]*models.Request, error) {
	return s.query(ctx, q, op, `SELECT `+requestColumns+` FROM approval_requests `+where, args)
}

func withRequestSteps(ctx context.Context, q pg.Querier, rows []requestRow) ([]*models.Request, error) {
	if len(rows) == 0 {
		return []*models.Request{}, nil
	}
	ids := make([]string, len(rows))
	for i := range rows {
		row := &rows[i]
		ids[i] = row.ID
	}

	type stepRow struct {
		ID                string     `db:"id"`
		RequestID         string     `db:"requestId"`
		StepNumber        int        `db:"stepNumber"`
		Name              *string    `db:"name"`
		Status            string     `db:"status"`
		RequiredApprovals int        `db:"requiredApprovals"`
		NotifyApprovers   *bool      `db:"notifyApprovers"`
		StartedAt         *time.Time `db:"startedAt"`
		CompletedAt       *time.Time `db:"completedAt"`
	}
	stepRows, err := q.Query(ctx, `SELECT id::text AS id, "requestId"::text AS "requestId", "stepNumber", name, status,
			"requiredApprovals", "notifyApprovers", "startedAt", "completedAt"
		FROM approval_request_steps WHERE "requestId" = ANY(@ids::uuid[]) ORDER BY "stepNumber" ASC`, pgx.NamedArgs{"ids": ids})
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
	approversByStep, err := approversByOwner(ctx, q, `SELECT "stepId"::text AS "ownerId", "userId"::text AS "userId", "groupId"::text AS "groupId"
		FROM approval_request_step_eligible_approvers WHERE "stepId" = ANY(@ids::uuid[]) ORDER BY id`, stepIDs)
	if err != nil {
		return nil, err
	}

	type decisionRow struct {
		ID             string     `db:"id"`
		StepID         string     `db:"stepId"`
		ApproverUserID string     `db:"approverUserId"`
		Decision       string     `db:"decision"`
		Comment        *string    `db:"comment"`
		CreatedAt      *time.Time `db:"createdAt"`
	}
	decisionsByStep := map[string][]models.StepDecision{}
	if len(stepIDs) > 0 {
		decisionRows, err := q.Query(ctx, `SELECT id::text AS id, "stepId"::text AS "stepId", "approverUserId"::text AS "approverUserId",
				decision, comment, "createdAt"
			FROM approval_request_approvals WHERE "stepId" = ANY(@ids::uuid[]) ORDER BY "createdAt", id`, pgx.NamedArgs{"ids": stepIDs})
		if err != nil {
			return nil, err
		}
		decisions, err := pgx.CollectRows(decisionRows, pgx.RowToStructByName[decisionRow])
		if err != nil {
			return nil, err
		}
		for _, d := range decisions {
			decisionsByStep[d.StepID] = append(decisionsByStep[d.StepID], models.StepDecision{
				ID: d.ID, StepID: d.StepID, ApproverUserID: d.ApproverUserID, Decision: models.Decision(d.Decision),
				Comment: d.Comment, CreatedAt: d.CreatedAt,
			})
		}
	}

	stepsByRequest := map[string][]models.RequestStepRecord{}
	for _, step := range steps {
		stepsByRequest[step.RequestID] = append(stepsByRequest[step.RequestID], models.RequestStepRecord{
			ID: step.ID, RequestID: step.RequestID, StepNumber: step.StepNumber, Name: step.Name,
			Status: models.StepStatus(step.Status), RequiredApprovals: step.RequiredApprovals,
			NotifyApprovers: step.NotifyApprovers != nil && *step.NotifyApprovers,
			StartedAt:       step.StartedAt, CompletedAt: step.CompletedAt,
			Approvers: approversByStep[step.ID], Approvals: decisionsByStep[step.ID],
		})
	}

	requests := make([]*models.Request, len(rows))
	for i := range rows {
		row := &rows[i]
		requests[i] = models.RestoreRequest(&models.RequestRecord{
			ID: row.ID, ProjectID: row.ProjectID, OrganizationID: row.OrganizationID, PolicyID: row.PolicyID,
			Type: row.Type, Status: models.RequestStatus(row.Status),
			Requester: models.Requester{
				UserID: row.RequesterID, MachineIdentityID: row.MachineIdentityID, Name: row.RequesterName, Email: row.RequesterEmail,
			},
			Justification: row.Justification, CurrentStep: row.CurrentStep, Payload: unwrap("requestData", row.RequestData),
			ExpiresAt: row.ExpiresAt, ScopeType: row.ScopeType, ScopeID: row.ScopeID,
			AutoApprovedAt: row.AutoApprovedAt, AutoApprovalEvidence: row.AutoApprovalEvidence,
			CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt, Steps: stepsByRequest[row.ID],
		})
	}
	return requests, nil
}

func (s *requestStore) FindByID(ctx context.Context, id string) (*models.Request, error) {
	return first(s.selectWhere(ctx, s.conn.Reader(pgtx.Replica), "RequestStore.FindByID", `WHERE id = @id::uuid`, pgx.NamedArgs{"id": id}))
}

func (s *requestStore) FindByIDPrimary(ctx context.Context, id string) (*models.Request, error) {
	return first(s.selectWhere(ctx, s.conn.Reader(pgtx.Primary), "RequestStore.FindByIDPrimary", `WHERE id = @id::uuid`, pgx.NamedArgs{"id": id}))
}

func (s *requestStore) FindByIDForUpdate(ctx context.Context, id string) (*models.Request, error) {
	return first(s.selectWhere(ctx, s.conn.Writer(), "RequestStore.FindByIDForUpdate", `WHERE id = @id::uuid FOR UPDATE`, pgx.NamedArgs{"id": id}))
}

func (s *requestStore) ListByIDs(ctx context.Context, ids []string) ([]*models.Request, error) {
	if len(ids) == 0 {
		return []*models.Request{}, nil
	}
	return s.selectWhere(ctx, s.conn.Reader(pgtx.Replica), "RequestStore.ListByIDs", `WHERE id = ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
}

func (s *requestStore) ListByIDsPrimary(ctx context.Context, ids []string) ([]*models.Request, error) {
	if len(ids) == 0 {
		return []*models.Request{}, nil
	}
	return s.selectWhere(ctx, s.conn.Reader(pgtx.Primary), "RequestStore.ListByIDsPrimary", `WHERE id = ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
}

func (s *requestStore) List(ctx context.Context, filter RequestFilter) ([]*models.Request, error) {
	args := pgx.NamedArgs{"type": filter.Type, "projectId": filter.ProjectID}
	where := `WHERE type = @type AND "projectId" = @projectId`
	if filter.Status != nil {
		args["status"] = string(*filter.Status)
		where += ` AND status = @status`
	}
	where += scopeClause(filter.Scope, args) + ` ORDER BY "createdAt" DESC`
	return s.selectWhere(ctx, s.conn.Reader(pgtx.Replica), "RequestStore.List", where, args)
}

func (s *requestStore) ListPendingByRequester(ctx context.Context, requestType, projectID string, requester RequesterFilter) ([]*models.Request, error) {
	column := `"requesterId"`
	if requester.IsMachineIdentity {
		column = `"machineIdentityId"`
	}
	return s.selectWhere(ctx, s.conn.Reader(pgtx.Replica), "RequestStore.ListPendingByRequester",
		`WHERE `+column+` = @requester::uuid AND type = @type AND "projectId" = @projectId AND status = 'pending'`,
		pgx.NamedArgs{"requester": requester.ID, "type": requestType, "projectId": projectID})
}

func (s *requestStore) ListPendingByPolicyForUpdate(ctx context.Context, policyID string) ([]*models.Request, error) {
	return s.selectWhere(ctx, s.conn.Writer(), "RequestStore.ListPendingByPolicyForUpdate",
		`WHERE "policyId" = @policyId::uuid AND status = 'pending' ORDER BY id FOR UPDATE`, pgx.NamedArgs{"policyId": policyID})
}

func (s *requestStore) Create(ctx context.Context, request *models.Request) (*models.Request, error) {
	const op = "RequestStore.Create"
	rec := request.Record()
	payload, err := wrap("requestData", rec.Payload)
	if err != nil {
		return nil, requestErr(op, err)
	}
	var evidence *string
	if len(rec.AutoApprovalEvidence) > 0 && string(rec.AutoApprovalEvidence) != "null" {
		text := string(rec.AutoApprovalEvidence)
		evidence = &text
	}
	w := s.conn.Writer()
	_, err = w.Exec(ctx, `INSERT INTO approval_requests (id, "projectId", "organizationId", "policyId", "requesterId", "machineIdentityId",
			"requesterName", "requesterEmail", type, status, justification, "currentStep", "requestData", "expiresAt",
			"scopeType", "scopeId", "autoApprovalEvidence", "autoApprovedAt")
		VALUES (@id::uuid, @projectId, @organizationId::uuid, @policyId::uuid, @requesterId::uuid, @machineIdentityId::uuid,
			@requesterName, @requesterEmail, @type, @status, @justification, @currentStep, @requestData::jsonb, @expiresAt,
			@scopeType, @scopeId::uuid, @autoApprovalEvidence::jsonb, @autoApprovedAt)`,
		pgx.NamedArgs{
			"id": rec.ID, "projectId": rec.ProjectID, "organizationId": rec.OrganizationID, "policyId": rec.PolicyID,
			"requesterId": rec.Requester.UserID, "machineIdentityId": rec.Requester.MachineIdentityID,
			"requesterName": rec.Requester.Name, "requesterEmail": rec.Requester.Email, "type": rec.Type,
			"status": string(rec.Status), "justification": rec.Justification, "currentStep": rec.CurrentStep,
			"requestData": payload, "expiresAt": rec.ExpiresAt, "scopeType": rec.ScopeType, "scopeId": rec.ScopeID,
			"autoApprovalEvidence": evidence, "autoApprovedAt": rec.AutoApprovedAt,
		})
	if err != nil {
		return nil, requestErr(op, err)
	}
	if err := insertRequestSteps(ctx, w, &rec); err != nil {
		return nil, requestErr(op, err)
	}
	return first(s.selectWhere(ctx, w, op, `WHERE id = @id::uuid`, pgx.NamedArgs{"id": rec.ID}))
}

func insertRequestSteps(ctx context.Context, w pg.Querier, rec *models.RequestRecord) error {
	stepIDs := make([]string, len(rec.Steps))
	approvers := make([][]models.Approver, len(rec.Steps))
	for i := range rec.Steps {
		step := &rec.Steps[i]
		stepIDs[i], approvers[i] = step.ID, step.Approvers
		_, err := w.Exec(ctx, `INSERT INTO approval_request_steps (id, "requestId", "stepNumber", name, status, "requiredApprovals",
				"notifyApprovers", "startedAt", "completedAt")
			VALUES (@id::uuid, @requestId::uuid, @stepNumber, @name, @status, @requiredApprovals, @notifyApprovers, @startedAt, @completedAt)`,
			pgx.NamedArgs{
				"id": step.ID, "requestId": rec.ID, "stepNumber": step.StepNumber, "name": step.Name, "status": string(step.Status),
				"requiredApprovals": step.RequiredApprovals, "notifyApprovers": step.NotifyApprovers,
				"startedAt": step.StartedAt, "completedAt": step.CompletedAt,
			})
		if err != nil {
			return err
		}
	}
	return insertApprovers(ctx, w, "approval_request_step_eligible_approvers", "stepId", stepIDs, approvers)
}

func (s *requestStore) Save(ctx context.Context, request *models.Request) (*models.Request, error) {
	const op = "RequestStore.Save"
	rec := request.Record()
	persisted := request.PersistedStatus()
	if persisted == nil {
		return nil, requestErr(op, errNotStored)
	}
	w := s.conn.Writer()
	args := pgx.NamedArgs{"id": rec.ID, "persisted": string(*persisted), "status": string(rec.Status), "currentStep": rec.CurrentStep}

	var matched bool
	if request.ReviewMode() == models.ReviewModeRevisable && !request.RowChanged() {
		// A revised review changes no column of the request row, so only confirm the status it was read with.
		err := w.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM approval_requests WHERE id = @id::uuid AND status = @persisted)`, args).Scan(&matched)
		if err != nil {
			return nil, requestErr(op, err)
		}
	} else {
		set := `status = @status, "currentStep" = @currentStep`
		if request.HasAutoApprovalChanged() {
			var evidence *string
			if len(rec.AutoApprovalEvidence) > 0 && string(rec.AutoApprovalEvidence) != "null" {
				text := string(rec.AutoApprovalEvidence)
				evidence = &text
			}
			args["autoApprovedAt"], args["autoApprovalEvidence"] = rec.AutoApprovedAt, evidence
			set += `, "autoApprovedAt" = @autoApprovedAt, "autoApprovalEvidence" = @autoApprovalEvidence::jsonb`
		}
		tag, err := w.Exec(ctx, `UPDATE approval_requests SET `+set+` WHERE id = @id::uuid AND status = @persisted`, args)
		if err != nil {
			return nil, requestErr(op, err)
		}
		matched = tag.RowsAffected() > 0
	}
	if !matched {
		return nil, errutil.Conflict("Request is not pending")
	}

	if request.HasReplacedSteps() {
		if _, err := w.Exec(ctx, `DELETE FROM approval_request_steps WHERE "requestId" = @id::uuid`, pgx.NamedArgs{"id": rec.ID}); err != nil {
			return nil, requestErr(op, err)
		}
		if err := insertRequestSteps(ctx, w, &rec); err != nil {
			return nil, requestErr(op, err)
		}
		return first(s.selectWhere(ctx, w, op, `WHERE id = @id::uuid`, pgx.NamedArgs{"id": rec.ID}))
	}

	for i := range rec.Steps {
		step := &rec.Steps[i]
		_, err := w.Exec(ctx, `UPDATE approval_request_steps SET status = @status, "startedAt" = @startedAt, "completedAt" = @completedAt
			WHERE id = @id::uuid`, pgx.NamedArgs{"id": step.ID, "status": string(step.Status), "startedAt": step.StartedAt, "completedAt": step.CompletedAt})
		if err != nil {
			return nil, requestErr(op, err)
		}
		for _, d := range step.Approvals {
			_, err := w.Exec(ctx, `INSERT INTO approval_request_approvals (id, "stepId", "approverUserId", decision, comment)
				VALUES (@id::uuid, @stepId::uuid, @approverUserId::uuid, @decision, @comment)
				ON CONFLICT (id) DO UPDATE SET decision = EXCLUDED.decision, comment = EXCLUDED.comment`,
				pgx.NamedArgs{"id": d.ID, "stepId": d.StepID, "approverUserId": d.ApproverUserID, "decision": string(d.Decision), "comment": d.Comment})
			if err != nil {
				return nil, requestErr(op, err)
			}
		}
	}
	return first(s.selectWhere(ctx, w, op, `WHERE id = @id::uuid`, pgx.NamedArgs{"id": rec.ID}))
}

func (s *requestStore) ClosePendingByPolicy(ctx context.Context, policyID string, closure models.RequestClosure) ([]*models.Request, error) {
	return s.query(ctx, s.conn.Writer(), "RequestStore.ClosePendingByPolicy",
		`UPDATE approval_requests SET status = @status WHERE status = 'pending' AND "policyId" = @policyId::uuid RETURNING `+requestColumns,
		pgx.NamedArgs{"status": string(closure), "policyId": policyID})
}

func (s *requestStore) ClosePendingInScope(ctx context.Context, policyType, scopeType, scopeID string, closure models.RequestClosure) ([]*models.Request, error) {
	return s.query(ctx, s.conn.Writer(), "RequestStore.ClosePendingInScope",
		`UPDATE approval_requests SET status = @status
		WHERE status = 'pending' AND type = @type AND "scopeType" = @scopeType AND "scopeId" = @scopeId::uuid RETURNING `+requestColumns,
		pgx.NamedArgs{"status": string(closure), "type": policyType, "scopeType": scopeType, "scopeId": scopeID})
}

func (s *requestStore) ClosePendingByIDs(ctx context.Context, ids []string, closure models.RequestClosure) ([]*models.Request, error) {
	if len(ids) == 0 {
		return []*models.Request{}, nil
	}
	return s.query(ctx, s.conn.Writer(), "RequestStore.ClosePendingByIDs",
		`UPDATE approval_requests SET status = @status WHERE status = 'pending' AND id = ANY(@ids::uuid[]) RETURNING `+requestColumns,
		pgx.NamedArgs{"status": string(closure), "ids": ids})
}

func (s *requestStore) DeleteInScope(ctx context.Context, policyType *string, scopeType, scopeID string) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM approval_requests
		WHERE "scopeType" = @scopeType AND "scopeId" = @scopeId::uuid AND (@type::text IS NULL OR type = @type::text)`,
		pgx.NamedArgs{"type": policyType, "scopeType": scopeType, "scopeId": scopeID})
	if err != nil {
		return requestErr("RequestStore.DeleteInScope", err)
	}
	return nil
}

func (s *requestStore) CloseOpenByPolicy(ctx context.Context, policyID string) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE approval_requests SET status = 'close' WHERE "policyId" = @policyId::uuid AND status = 'open'`,
		pgx.NamedArgs{"policyId": policyID})
	if err != nil {
		return requestErr("RequestStore.CloseOpenByPolicy", err)
	}
	return nil
}

func (s *requestStore) CloseOverdue(ctx context.Context, now time.Time, limit int) ([]*models.Request, error) {
	return s.query(ctx, s.conn.Writer(), "RequestStore.CloseOverdue",
		`UPDATE approval_requests SET status = 'expired'
		WHERE status = 'pending' AND id IN (
			SELECT id FROM approval_requests WHERE status = 'pending' AND "expiresAt" IS NOT NULL AND "expiresAt" < @now LIMIT @limit
		) RETURNING `+requestColumns, pgx.NamedArgs{"now": now, "limit": limit})
}
