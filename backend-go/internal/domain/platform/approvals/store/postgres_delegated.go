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
	pgUniqueViolation     = "23505"
	pgForeignKeyViolation = "23503"
)

func pgErrorCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code
	}
	return ""
}

type delegatedPolicyStore struct{ conn pgtx.Conn }

// NewDelegatedPolicyStore returns the DelegatedPolicyStore backed by delegated_approval_policies.
func NewDelegatedPolicyStore(conn pgtx.Conn) DelegatedPolicyStore {
	return &delegatedPolicyStore{conn: conn}
}

const delegatedPolicyColumns = `id::text AS id, "policyId"::text AS "policyId", type, "connectionId"::text AS "connectionId", "createdAt", "updatedAt"`

type delegatedPolicyRow struct {
	ID           string    `db:"id"`
	PolicyID     string    `db:"policyId"`
	Type         string    `db:"type"`
	ConnectionID string    `db:"connectionId"`
	CreatedAt    time.Time `db:"createdAt"`
	UpdatedAt    time.Time `db:"updatedAt"`
}

func delegatedPolicyErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query delegated approval policies").WithErrf("approvals.%s: %w", op, err)
}

func (s *delegatedPolicyStore) one(ctx context.Context, q pg.Querier, op, sql string, args pgx.NamedArgs) (*models.DelegatedPolicy, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, delegatedPolicyErr(op, err)
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[delegatedPolicyRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, delegatedPolicyErr(op, err)
	}
	return models.RestoreDelegatedPolicy(&models.DelegatedPolicyRecord{
		ID: row.ID, PolicyID: row.PolicyID, Type: models.DelegatedPolicyType(row.Type), ConnectionID: row.ConnectionID,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
	}), nil
}

func (s *delegatedPolicyStore) FindByPolicyID(ctx context.Context, policyID string) (*models.DelegatedPolicy, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Replica), "DelegatedPolicyStore.FindByPolicyID",
		`SELECT `+delegatedPolicyColumns+` FROM delegated_approval_policies WHERE "policyId" = @policyId::uuid`,
		pgx.NamedArgs{"policyId": policyID})
}

func (s *delegatedPolicyStore) FindByPolicyIDPrimary(ctx context.Context, policyID string) (*models.DelegatedPolicy, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Primary), "DelegatedPolicyStore.FindByPolicyIDPrimary",
		`SELECT `+delegatedPolicyColumns+` FROM delegated_approval_policies WHERE "policyId" = @policyId::uuid`,
		pgx.NamedArgs{"policyId": policyID})
}

func (s *delegatedPolicyStore) Create(ctx context.Context, policy *models.DelegatedPolicy) (*models.DelegatedPolicy, error) {
	rec := policy.Record()
	created, err := s.one(ctx, s.conn.Writer(), "DelegatedPolicyStore.Create", `
		INSERT INTO delegated_approval_policies (id, "policyId", type, "connectionId")
		VALUES (@id::uuid, @policyId::uuid, @type, @connectionId::uuid)
		RETURNING `+delegatedPolicyColumns,
		pgx.NamedArgs{"id": rec.ID, "policyId": rec.PolicyID, "type": string(rec.Type), "connectionId": rec.ConnectionID})
	if pgErrorCode(err) == pgUniqueViolation {
		return nil, errutil.BadRequest("Approval policy with ID '%s' already has a delegated approver configured", rec.PolicyID)
	}
	return created, err
}

func (s *delegatedPolicyStore) Save(ctx context.Context, policy *models.DelegatedPolicy) (*models.DelegatedPolicy, error) {
	rec := policy.Record()
	return s.one(ctx, s.conn.Writer(), "DelegatedPolicyStore.Save", `
		UPDATE delegated_approval_policies SET type = @type, "connectionId" = @connectionId::uuid
		WHERE "policyId" = @policyId::uuid
		RETURNING `+delegatedPolicyColumns,
		pgx.NamedArgs{"policyId": rec.PolicyID, "type": string(rec.Type), "connectionId": rec.ConnectionID})
}

func (s *delegatedPolicyStore) DeleteByPolicyID(ctx context.Context, policyID string) (*models.DelegatedPolicy, error) {
	return s.one(ctx, s.conn.Writer(), "DelegatedPolicyStore.DeleteByPolicyID",
		`DELETE FROM delegated_approval_policies WHERE "policyId" = @policyId::uuid RETURNING `+delegatedPolicyColumns,
		pgx.NamedArgs{"policyId": policyID})
}

type delegatedRequestStore struct {
	conn pgtx.Conn
}

// NewDelegatedRequestStore returns the DelegatedRequestStore backed by delegated_approval_requests.
func NewDelegatedRequestStore(conn pgtx.Conn) DelegatedRequestStore {
	return &delegatedRequestStore{conn: conn}
}

const delegatedRequestColumns = `d.id::text AS id, d."requestId"::text AS "requestId", d."providerType", d.status, d.details,
	d."encryptedCallbackToken", d."providerRequestId", d."callbackAttempts", d."decisionReadRequestedAt",
	d."dispatchEventId"::text AS "dispatchEventId", d."createdAt", d."updatedAt"`

type delegatedRequestRow struct {
	ID                      string          `db:"id"`
	RequestID               string          `db:"requestId"`
	ProviderType            string          `db:"providerType"`
	Status                  string          `db:"status"`
	Details                 json.RawMessage `db:"details"`
	EncryptedCallbackToken  []byte          `db:"encryptedCallbackToken"`
	ProviderRequestID       *string         `db:"providerRequestId"`
	CallbackAttempts        int             `db:"callbackAttempts"`
	DecisionReadRequestedAt *time.Time      `db:"decisionReadRequestedAt"`
	DispatchEventID         string          `db:"dispatchEventId"`
	CreatedAt               time.Time       `db:"createdAt"`
	UpdatedAt               time.Time       `db:"updatedAt"`
}

// A row whose details cannot be read is served as if it had none, so one bad row cannot take a listing down.
func (row *delegatedRequestRow) model() *models.DelegatedRequest {
	var details models.DelegatedRequestDetails
	if err := json.Unmarshal(row.Details, &details); err != nil {
		details = models.DelegatedRequestDetails{}
	}
	return models.RestoreDelegatedRequest(&models.DelegatedRequestRecord{
		ID: row.ID, RequestID: row.RequestID, ProviderType: models.DelegatedPolicyType(row.ProviderType),
		Status: models.DelegatedRequestStatus(row.Status), Details: details, EncryptedCallbackToken: row.EncryptedCallbackToken,
		ProviderRequestID: row.ProviderRequestID, CallbackAttempts: row.CallbackAttempts,
		DecisionReadRequestedAt: row.DecisionReadRequestedAt, DispatchEventID: row.DispatchEventID,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
	})
}

func delegatedRequestErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query delegated approval requests").WithErrf("approvals.%s: %w", op, err)
}

func (s *delegatedRequestStore) query(ctx context.Context, q pg.Querier, op, sql string, args pgx.NamedArgs) ([]*models.DelegatedRequest, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, delegatedRequestErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[delegatedRequestRow])
	if err != nil {
		return nil, delegatedRequestErr(op, err)
	}
	out := make([]*models.DelegatedRequest, len(found))
	for i := range found {
		out[i] = found[i].model()
	}
	return out, nil
}

func (s *delegatedRequestStore) FindByID(ctx context.Context, id string) (*models.DelegatedRequest, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Replica), "DelegatedRequestStore.FindByID",
		`SELECT `+delegatedRequestColumns+` FROM delegated_approval_requests d WHERE d.id = @id::uuid`, pgx.NamedArgs{"id": id}))
}

func (s *delegatedRequestStore) FindByIDPrimary(ctx context.Context, id string) (*models.DelegatedRequest, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Primary), "DelegatedRequestStore.FindByIDPrimary",
		`SELECT `+delegatedRequestColumns+` FROM delegated_approval_requests d WHERE d.id = @id::uuid`, pgx.NamedArgs{"id": id}))
}

func (s *delegatedRequestStore) FindByRequestID(ctx context.Context, requestID string) (*models.DelegatedRequest, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Replica), "DelegatedRequestStore.FindByRequestID",
		`SELECT `+delegatedRequestColumns+` FROM delegated_approval_requests d WHERE d."requestId" = @requestId::uuid`,
		pgx.NamedArgs{"requestId": requestID}))
}

func (s *delegatedRequestStore) FindByRequestIDPrimary(ctx context.Context, requestID string) (*models.DelegatedRequest, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Primary), "DelegatedRequestStore.FindByRequestIDPrimary",
		`SELECT `+delegatedRequestColumns+` FROM delegated_approval_requests d WHERE d."requestId" = @requestId::uuid`,
		pgx.NamedArgs{"requestId": requestID}))
}

func (s *delegatedRequestStore) ListByRequestIDs(ctx context.Context, requestIDs []string) ([]*models.DelegatedRequest, error) {
	if len(requestIDs) == 0 {
		return nil, nil
	}
	return s.query(ctx, s.conn.Reader(pgtx.Replica), "DelegatedRequestStore.ListByRequestIDs",
		`SELECT `+delegatedRequestColumns+` FROM delegated_approval_requests d WHERE d."requestId" = ANY(@ids::uuid[])`,
		pgx.NamedArgs{"ids": requestIDs})
}

func (s *delegatedRequestStore) FindByProviderRequestID(ctx context.Context, providerRequestID string) (*DelegatedRequestInScope, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT `+delegatedRequestColumns+`, q."organizationId"::text AS "organizationId", q."projectId" AS "projectId"
		FROM delegated_approval_requests d JOIN approval_requests q ON q.id = d."requestId"
		WHERE d."providerRequestId" = @providerRequestId LIMIT 1`,
		pgx.NamedArgs{"providerRequestId": providerRequestID})
	if err != nil {
		return nil, delegatedRequestErr("DelegatedRequestStore.FindByProviderRequestID", err)
	}
	type scopedRow struct {
		delegatedRequestRow
		OrganizationID string `db:"organizationId"`
		ProjectID      string `db:"projectId"`
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[scopedRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, delegatedRequestErr("DelegatedRequestStore.FindByProviderRequestID", err)
	}
	return &DelegatedRequestInScope{Request: row.model(), OrganizationID: row.OrganizationID, ProjectID: row.ProjectID}, nil
}

func (s *delegatedRequestStore) Create(ctx context.Context, request *models.DelegatedRequest) (*models.DelegatedRequest, error) {
	rec := request.Record()
	details, err := json.Marshal(rec.Details)
	if err != nil {
		return nil, delegatedRequestErr("DelegatedRequestStore.Create", err)
	}
	created, err := first(s.query(ctx, s.conn.Writer(), "DelegatedRequestStore.Create", `
		WITH d AS (
			INSERT INTO delegated_approval_requests (id, "requestId", "providerType", status, details, "dispatchEventId")
			VALUES (@id::uuid, @requestId::uuid, @providerType, @status, @details::jsonb, @dispatchEventId::uuid)
			RETURNING *
		) SELECT `+delegatedRequestColumns+` FROM d`,
		pgx.NamedArgs{
			"id": rec.ID, "requestId": rec.RequestID, "providerType": string(rec.ProviderType), "status": string(rec.Status),
			"details": string(details), "dispatchEventId": rec.DispatchEventID,
		}))
	switch pgErrorCode(err) {
	case pgUniqueViolation:
		return nil, errutil.BadRequest("Approval request with ID '%s' already has a delegated approval request", rec.RequestID)
	case pgForeignKeyViolation:
		return nil, errutil.NotFound("Approval request with ID '%s' not found", rec.RequestID)
	}
	return created, err
}

func (s *delegatedRequestStore) Apply(ctx context.Context, id string, t *models.DelegatedTransition) (*models.DelegatedRequest, error) {
	patch, err := t.DetailsPatchJSON()
	if err != nil {
		return nil, delegatedRequestErr("DelegatedRequestStore.Apply", err)
	}
	args := pgx.NamedArgs{"id": id, "clearDecisionRead": t.ClearDecisionRead}
	var expectedStatus, status *string
	if t.ExpectedStatus != nil {
		v := string(*t.ExpectedStatus)
		expectedStatus = &v
	}
	if t.Status != nil {
		v := string(*t.Status)
		status = &v
	}
	var patchArg *string
	if patch != nil {
		v := string(patch)
		patchArg = &v
	}
	args["expectedStatus"], args["expectedDispatchEventId"] = expectedStatus, t.ExpectedDispatchEventID
	args["status"], args["providerRequestId"], args["dispatchEventId"], args["patch"] = status, t.ProviderRequestID, t.DispatchEventID, patchArg
	return first(s.query(ctx, s.conn.Writer(), "DelegatedRequestStore.Apply", `
		WITH d AS (
			UPDATE delegated_approval_requests SET
				status = COALESCE(@status::text, status),
				"providerRequestId" = COALESCE(@providerRequestId::text, "providerRequestId"),
				"dispatchEventId" = COALESCE(@dispatchEventId::uuid, "dispatchEventId"),
				"decisionReadRequestedAt" = CASE WHEN @clearDecisionRead::boolean THEN NULL ELSE "decisionReadRequestedAt" END,
				details = CASE WHEN @patch::jsonb IS NULL THEN details ELSE COALESCE(details, '{}'::jsonb) || @patch::jsonb END
			WHERE id = @id::uuid
				AND (@expectedStatus::text IS NULL OR status = @expectedStatus::text)
				AND (@expectedDispatchEventId::uuid IS NULL OR "dispatchEventId" = @expectedDispatchEventId::uuid)
			RETURNING *
		) SELECT `+delegatedRequestColumns+` FROM d`, args))
}

func (s *delegatedRequestStore) IssueCallbackToken(ctx context.Context, id string, encrypted []byte) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		UPDATE delegated_approval_requests SET "encryptedCallbackToken" = @token
		WHERE id = @id::uuid AND "encryptedCallbackToken" IS NULL`,
		pgx.NamedArgs{"id": id, "token": encrypted})
	if err != nil {
		return false, delegatedRequestErr("DelegatedRequestStore.IssueCallbackToken", err)
	}
	return tag.RowsAffected() > 0, nil
}

// Concurrent claims on one row serialize on its lock, and the loser re-evaluates the WHERE against the winner's
// write, so only one caller gets the row back.
func (s *delegatedRequestStore) ClaimDecisionRead(ctx context.Context, id string, staleBefore, now time.Time) (*models.DelegatedRequest, error) {
	return first(s.query(ctx, s.conn.Writer(), "DelegatedRequestStore.ClaimDecisionRead", `
		WITH d AS (
			UPDATE delegated_approval_requests SET "decisionReadRequestedAt" = @now
			WHERE id = @id::uuid AND status = @waiting
				AND ("decisionReadRequestedAt" IS NULL OR "decisionReadRequestedAt" < @staleBefore)
			RETURNING *
		) SELECT `+delegatedRequestColumns+` FROM d`,
		pgx.NamedArgs{"id": id, "waiting": string(models.DelegatedStatusWaitingApproval), "now": now, "staleBefore": staleBefore}))
}

func (s *delegatedRequestStore) IncrementCallbackAttempts(ctx context.Context, id string) (*models.DelegatedRequest, error) {
	return first(s.query(ctx, s.conn.Writer(), "DelegatedRequestStore.IncrementCallbackAttempts", `
		WITH d AS (
			UPDATE delegated_approval_requests SET "callbackAttempts" = "callbackAttempts" + 1
			WHERE id = @id::uuid RETURNING *
		) SELECT `+delegatedRequestColumns+` FROM d`, pgx.NamedArgs{"id": id}))
}
