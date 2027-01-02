package store

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const visibleRequests = `FROM approval_requests ar
	JOIN secret_change_requests scr ON scr."approvalRequestId" = ar.id
	JOIN secret_folders f ON f.id = scr."folderId"
	JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
	JOIN projects p ON p.id = e."projectId" AND p."deleteAfter" IS NULL
	WHERE ar.type = 'secret-change' AND ar."projectId" = @projectId
	AND (@policyId::uuid IS NULL OR ar."policyId" = @policyId::uuid)
	AND (@userId::uuid IS NULL OR ar."requesterId" = @userId::uuid OR EXISTS (
		SELECT 1 FROM approval_request_steps s
		JOIN approval_request_step_eligible_approvers ea ON ea."stepId" = s.id
		LEFT JOIN user_group_membership ugm ON ugm."groupId" = ea."groupId"
		WHERE s."requestId" = ar.id AND (ea."userId" = @userId::uuid OR ugm."userId" = @userId::uuid)))`

func (s *postgres) Count(ctx context.Context, f models.CountFilter) (*models.Counts, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT ar.status, count(ar.id) `+visibleRequests+` GROUP BY ar.status`,
		pgx.NamedArgs{"projectId": f.ProjectID, "policyId": f.PolicyID, "userId": f.VisibleToUserID})
	if err != nil {
		return nil, errutil.DatabaseErr("CountSecretChangeRequestsByProjectId").WithErr(err)
	}
	counts := &models.Counts{}
	var status string
	var n int
	_, err = pgx.ForEachRow(rows, []any{&status, &n}, func() error {
		switch models.Status(status) {
		case models.StatusOpen:
			counts.Open = n
		case models.StatusClosed:
			counts.Closed = n
		}
		return nil
	})
	if err != nil {
		return nil, errutil.DatabaseErr("CountSecretChangeRequestsByProjectId").WithErr(err)
	}
	return counts, nil
}
