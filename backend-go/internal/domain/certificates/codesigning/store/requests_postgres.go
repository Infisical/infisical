package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// signerRequestsQuery lists a signer's signing approval requests, one row per request with its active grant (or
// its newest one), the successful signings made with that grant, and the access status models.RequestAccessStatus
// describes.
const signerRequestsQuery = `
	SELECT * FROM (
		SELECT DISTINCT ON (r.id) r.id, r."projectId", r."organizationId", r."policyId", r."requesterId",
			r."requesterName", r."requesterEmail", r.type, r.status, r.justification, r."currentStep", r."requestData",
			r."expiresAt", r."createdAt", r."updatedAt", r."machineIdentityId", r."scopeType", r."scopeId",
			r."autoApprovedAt", r."autoApprovalEvidence",
			g.attributes AS "grantAttributes", g."expiresAt" AS "grantExpiresAt", g.status AS "grantStatus",
			COALESCE(u."usedSignings", 0)::int AS "usedSignings",
			CASE
				WHEN r.status = 'approved' AND g.status = 'revoked'
					AND (g."expiresAt" IS NULL OR g."revokedAt" IS NULL OR g."revokedAt" < g."expiresAt")
					THEN 'cancelled'
				WHEN r.status = 'approved' AND (g.status = 'expired' OR g."expiresAt" <= NOW())
					THEN 'expired'
				ELSE r.status
			END AS "accessStatus"
		FROM approval_requests r
		LEFT JOIN approval_request_grants g ON g."requestId" = r.id
		LEFT JOIN (
			SELECT "approvalGrantId", COUNT(*) AS "usedSignings" FROM pki_signing_operations
			WHERE status = 'success' AND "approvalGrantId" IS NOT NULL GROUP BY "approvalGrantId"
		) u ON u."approvalGrantId" = g.id
		WHERE r."projectId" = @projectId AND r.type = 'cert-code-signing' AND r."scopeType" = 'pki-signer'
			AND r."scopeId" = @signerId
		ORDER BY r.id, (g.status = 'active') DESC NULLS LAST, g."createdAt" DESC NULLS LAST
	) dedup
	WHERE (@statuses::text[] IS NULL OR "accessStatus" = ANY(@statuses::text[]))`

type signerRequestRow struct {
	ID                   uuid.UUID  `db:"id"`
	ProjectID            string     `db:"projectId"`
	OrganizationID       uuid.UUID  `db:"organizationId"`
	PolicyID             *uuid.UUID `db:"policyId"`
	RequesterID          *uuid.UUID `db:"requesterId"`
	RequesterName        string     `db:"requesterName"`
	RequesterEmail       string     `db:"requesterEmail"`
	Type                 string     `db:"type"`
	Status               string     `db:"status"`
	Justification        *string    `db:"justification"`
	CurrentStep          int        `db:"currentStep"`
	RequestData          []byte     `db:"requestData"`
	ExpiresAt            *time.Time `db:"expiresAt"`
	CreatedAt            time.Time  `db:"createdAt"`
	UpdatedAt            time.Time  `db:"updatedAt"`
	MachineIdentityID    *uuid.UUID `db:"machineIdentityId"`
	ScopeType            *string    `db:"scopeType"`
	ScopeID              *uuid.UUID `db:"scopeId"`
	AutoApprovedAt       *time.Time `db:"autoApprovedAt"`
	AutoApprovalEvidence []byte     `db:"autoApprovalEvidence"`
	GrantAttributes      []byte     `db:"grantAttributes"`
	GrantExpiresAt       *time.Time `db:"grantExpiresAt"`
	GrantStatus          *string    `db:"grantStatus"`
	UsedSignings         int        `db:"usedSignings"`
	AccessStatus         string     `db:"accessStatus"`
}

func (r *signerRequestRow) model() models.SignerRequest {
	out := models.SignerRequest{
		ID: r.ID, ProjectID: r.ProjectID, OrganizationID: r.OrganizationID, PolicyID: r.PolicyID, RequesterID: r.RequesterID,
		RequesterName: r.RequesterName, RequesterEmail: r.RequesterEmail, Type: r.Type, Status: r.Status,
		Justification: r.Justification, CurrentStep: r.CurrentStep, RequestData: r.RequestData, CreatedAt: r.CreatedAt,
		UpdatedAt: r.UpdatedAt, MachineIdentityID: r.MachineIdentityID, ScopeType: r.ScopeType, ScopeID: r.ScopeID,
		AutoApprovedAt: r.AutoApprovedAt, AutoApprovalEvidence: r.AutoApprovalEvidence, GrantAttributes: r.GrantAttributes,
		GrantExpiresAt: r.GrantExpiresAt, GrantStatus: r.GrantStatus, UsedSignings: r.UsedSignings, AccessStatus: r.AccessStatus,
		ExpiresAt: r.GrantExpiresAt,
	}
	if out.ExpiresAt == nil {
		out.ExpiresAt = r.ExpiresAt
	}
	var attributes struct {
		MaxSignings *int `json:"maxSignings"`
	}
	if json.Unmarshal(r.GrantAttributes, &attributes) == nil {
		out.MaxSignings = attributes.MaxSignings
	}
	return out
}

func statusArg(statuses []string) any {
	if len(statuses) == 0 {
		return nil
	}
	return statuses
}

func (s *postgres) ListRequests(ctx context.Context, projectID string, signerID uuid.UUID, q *RequestQuery) ([]models.SignerRequest, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, signerRequestsQuery+`
		ORDER BY "createdAt" DESC OFFSET @offset LIMIT @limit`, pgx.NamedArgs{
		"projectId": projectID, "signerId": signerID, "statuses": statusArg(q.AccessStatuses), "offset": q.Offset, "limit": q.Limit,
	})
	if err != nil {
		return nil, dbErr("ListRequests", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[signerRequestRow])
	if err != nil {
		return nil, dbErr("ListRequests", err)
	}
	out := make([]models.SignerRequest, 0, len(found))
	for i := range found {
		out = append(out, found[i].model())
	}
	return out, nil
}

func (s *postgres) CountRequests(ctx context.Context, projectID string, signerID uuid.UUID, accessStatuses []string) (int, error) {
	var n int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT COUNT(*) FROM (`+signerRequestsQuery+`) counted`, pgx.NamedArgs{
		"projectId": projectID, "signerId": signerID, "statuses": statusArg(accessStatuses),
	}).Scan(&n)
	if err != nil {
		return 0, dbErr("CountRequests", err)
	}
	return n, nil
}
