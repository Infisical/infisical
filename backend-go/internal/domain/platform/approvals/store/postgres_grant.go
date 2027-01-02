package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var errNotStored = errors.New("the model was never stored, so it has no status to compare against")

type grantStore struct {
	conn pgtx.Conn
}

// NewGrantStore returns the GrantStore backed by approval_request_grants.
func NewGrantStore(conn pgtx.Conn) GrantStore { return &grantStore{conn: conn} }

const grantColumns = `id::text AS id, "projectId", "requestId"::text AS "requestId", type, status, attributes,
	"granteeUserId"::text AS "granteeUserId", "granteeMachineIdentityId"::text AS "granteeMachineIdentityId", "isBreakGlass",
	"bypassReason", "createdAt", "expiresAt", "revokedAt", "revokedByUserId"::text AS "revokedByUserId", "revocationReason"`

type grantRow struct {
	ID                       string          `db:"id"`
	ProjectID                string          `db:"projectId"`
	RequestID                *string         `db:"requestId"`
	Type                     string          `db:"type"`
	Status                   string          `db:"status"`
	Attributes               json.RawMessage `db:"attributes"`
	GranteeUserID            *string         `db:"granteeUserId"`
	GranteeMachineIdentityID *string         `db:"granteeMachineIdentityId"`
	IsBreakGlass             bool            `db:"isBreakGlass"`
	BypassReason             *string         `db:"bypassReason"`
	CreatedAt                *time.Time      `db:"createdAt"`
	ExpiresAt                *time.Time      `db:"expiresAt"`
	RevokedAt                *time.Time      `db:"revokedAt"`
	RevokedByUserID          *string         `db:"revokedByUserId"`
	RevocationReason         *string         `db:"revocationReason"`
}

func grantErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query approval grants").WithErrf("approvals.%s: %w", op, err)
}

func (s *grantStore) query(ctx context.Context, q pg.Querier, op, sql string, args pgx.NamedArgs) ([]*models.Grant, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, grantErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[grantRow])
	if err != nil {
		return nil, grantErr(op, err)
	}
	grants := make([]*models.Grant, len(found))
	for i := range found {
		row := &found[i]
		grants[i] = models.RestoreGrant(&models.GrantRecord{
			ID: row.ID, ProjectID: row.ProjectID, RequestID: row.RequestID, Type: row.Type, Status: models.GrantStatus(row.Status),
			Attributes: row.Attributes, GranteeUserID: row.GranteeUserID, GranteeMachineIdentityID: row.GranteeMachineIdentityID,
			IsBreakGlass: row.IsBreakGlass, BypassReason: row.BypassReason, CreatedAt: row.CreatedAt, ExpiresAt: row.ExpiresAt,
			RevokedAt: row.RevokedAt, RevokedByUserID: row.RevokedByUserID, RevocationReason: row.RevocationReason,
		})
	}
	return grants, nil
}

func (s *grantStore) FindByID(ctx context.Context, id string) (*models.Grant, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Replica), "GrantStore.FindByID",
		`SELECT `+grantColumns+` FROM approval_request_grants WHERE id = @id::uuid`, pgx.NamedArgs{"id": id}))
}

func (s *grantStore) FindByIDPrimary(ctx context.Context, id string) (*models.Grant, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Primary), "GrantStore.FindByIDPrimary",
		`SELECT `+grantColumns+` FROM approval_request_grants WHERE id = @id::uuid`, pgx.NamedArgs{"id": id}))
}

func (s *grantStore) FindByIDForUpdate(ctx context.Context, id string) (*models.Grant, error) {
	return first(s.query(ctx, s.conn.Writer(), "GrantStore.FindByIDForUpdate",
		`SELECT `+grantColumns+` FROM approval_request_grants WHERE id = @id::uuid FOR UPDATE`, pgx.NamedArgs{"id": id}))
}

func (s *grantStore) List(ctx context.Context, filter GrantFilter) ([]*models.Grant, error) {
	args := pgx.NamedArgs{"type": filter.Type, "projectId": filter.ProjectID}
	where := `WHERE type = @type AND "projectId" = @projectId`
	if filter.Scope != nil && !filter.Scope.Any {
		if filter.Scope.Type == nil {
			where += ` AND NOT EXISTS (SELECT 1 FROM approval_requests r WHERE r.id = approval_request_grants."requestId" AND r."scopeType" IS NOT NULL)`
		} else {
			args["scopeType"], args["scopeId"] = *filter.Scope.Type, filter.Scope.ID
			where += ` AND EXISTS (SELECT 1 FROM approval_requests r WHERE r.id = approval_request_grants."requestId"
				AND r."scopeType" = @scopeType AND r."scopeId" = @scopeId::uuid)`
		}
	}
	if filter.Status != nil {
		args["status"] = string(*filter.Status)
		where += ` AND status = @status`
	}
	if filter.Grantee != nil {
		args["grantee"] = filter.Grantee.ID
		if filter.Grantee.IsMachineIdentity {
			where += ` AND "granteeMachineIdentityId" = @grantee::uuid`
		} else {
			where += ` AND "granteeUserId" = @grantee::uuid`
		}
	}
	return s.query(ctx, s.conn.Reader(pgtx.Replica), "GrantStore.List", `SELECT `+grantColumns+` FROM approval_request_grants `+where+` ORDER BY "createdAt", id`, args)
}

func (s *grantStore) ListByRequestIDs(ctx context.Context, requestIDs []string) ([]*models.Grant, error) {
	if len(requestIDs) == 0 {
		return []*models.Grant{}, nil
	}
	return s.query(ctx, s.conn.Reader(pgtx.Replica), "GrantStore.ListByRequestIDs",
		`SELECT `+grantColumns+` FROM approval_request_grants WHERE "requestId" = ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": requestIDs})
}

func (s *grantStore) ListActiveByPolicy(ctx context.Context, policyID string) ([]*models.Grant, error) {
	return s.query(ctx, s.conn.Reader(pgtx.Replica), "GrantStore.ListActiveByPolicy",
		`SELECT `+grantColumns+` FROM approval_request_grants WHERE status = 'active'
			AND "requestId" IN (SELECT id FROM approval_requests WHERE "policyId" = @policyId::uuid)`, pgx.NamedArgs{"policyId": policyID})
}

func (s *grantStore) Create(ctx context.Context, grant *models.Grant) (*models.Grant, error) {
	rec := grant.Record()
	attributes := string(rec.Attributes)
	if attributes == "" {
		attributes = "null"
	}
	return first(s.query(ctx, s.conn.Writer(), "GrantStore.Create",
		`INSERT INTO approval_request_grants (id, "projectId", "requestId", type, status, attributes, "granteeUserId",
			"granteeMachineIdentityId", "isBreakGlass", "bypassReason", "expiresAt")
		VALUES (@id::uuid, @projectId, @requestId::uuid, @type, @status, @attributes::jsonb, @granteeUserId::uuid,
			@granteeMachineIdentityId::uuid, @isBreakGlass, @bypassReason, @expiresAt)
		RETURNING `+grantColumns, pgx.NamedArgs{
			"id": rec.ID, "projectId": rec.ProjectID, "requestId": rec.RequestID, "type": rec.Type, "status": string(rec.Status),
			"attributes": attributes, "granteeUserId": rec.GranteeUserID, "granteeMachineIdentityId": rec.GranteeMachineIdentityID,
			"isBreakGlass": rec.IsBreakGlass, "bypassReason": rec.BypassReason, "expiresAt": rec.ExpiresAt,
		}))
}

func (s *grantStore) Save(ctx context.Context, grant *models.Grant) (*models.Grant, error) {
	const op = "GrantStore.Save"
	persisted := grant.PersistedStatus()
	if persisted == nil {
		return nil, grantErr(op, errNotStored)
	}
	rec := grant.Record()
	saved, err := first(s.query(ctx, s.conn.Writer(), op,
		`UPDATE approval_request_grants SET status = @status, "revokedAt" = @revokedAt, "revokedByUserId" = @revokedByUserId::uuid,
			"revocationReason" = @revocationReason
		WHERE id = @id::uuid AND status = @persisted RETURNING `+grantColumns, pgx.NamedArgs{
			"id": rec.ID, "persisted": string(*persisted), "status": string(rec.Status), "revokedAt": rec.RevokedAt,
			"revokedByUserId": rec.RevokedByUserID, "revocationReason": rec.RevocationReason,
		}))
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, errutil.Conflict("Grant is not active")
	}
	return saved, nil
}

func (s *grantStore) ExpireOverdue(ctx context.Context, now time.Time) (int, error) {
	tag, err := s.conn.Writer().Exec(ctx, `UPDATE approval_request_grants SET status = 'expired'
		WHERE status = 'active' AND "expiresAt" IS NOT NULL AND "expiresAt" < @now`, pgx.NamedArgs{"now": now})
	if err != nil {
		return 0, grantErr("GrantStore.ExpireOverdue", err)
	}
	return int(tag.RowsAffected()), nil
}

func (s *grantStore) RevokeActiveByIDs(ctx context.Context, ids []string, now time.Time) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `UPDATE approval_request_grants SET status = 'revoked', "revokedAt" = @now
		WHERE id = ANY(@ids::uuid[]) AND status = 'active'`, pgx.NamedArgs{"ids": ids, "now": now})
	if err != nil {
		return 0, grantErr("GrantStore.RevokeActiveByIDs", err)
	}
	return int(tag.RowsAffected()), nil
}
