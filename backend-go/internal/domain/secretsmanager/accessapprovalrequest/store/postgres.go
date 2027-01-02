package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const secretAccessType = "secret-access"

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const requestColumns = `id::text, "projectId", "organizationId"::text, "policyId"::text, "requesterId"::text, "requesterName",
	"requesterEmail", status, justification, "currentStep", "requestData", "expiresAt", "createdAt", "updatedAt"`

func scanRequest(row pgx.CollectableRow) (*models.Request, error) {
	var r models.Request
	err := row.Scan(&r.ID, &r.ProjectID, &r.OrganizationID, &r.PolicyID, &r.RequesterID, &r.RequesterName, &r.RequesterEmail,
		&r.Status, &r.Justification, &r.CurrentStep, &r.RequestData, &r.ExpiresAt, &r.CreatedAt, &r.UpdatedAt)
	return &r, err
}

func (s *postgres) requests(ctx context.Context, reader pg.Querier, name, query string, args pgx.NamedArgs) ([]*models.Request, error) {
	rows, err := reader.Query(ctx, query, args)
	if err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	out, err := pgx.CollectRows(rows, scanRequest)
	if err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	return out, nil
}

// FindByID reads the primary because callers re-read a request right after the approvals domain changed it.
func (s *postgres) FindByID(ctx context.Context, requestID string) (*models.Request, error) {
	reader := s.conn.Reader(pgtx.Primary)
	found, err := s.requests(ctx, reader, "Find secret access approval request by id", `SELECT `+requestColumns+`
		FROM approval_requests WHERE id::text = @id AND type = @type`, pgx.NamedArgs{"id": requestID, "type": secretAccessType})
	if err != nil || len(found) == 0 {
		return nil, err
	}
	request := found[0]
	grants, err := s.grants(ctx, reader, []string{request.ID})
	if err != nil {
		return nil, err
	}
	if len(grants) > 0 {
		request.Grant = &grants[0]
		privileges, err := s.PrivilegesByGrantIDs(ctx, []string{grants[0].ID})
		if err != nil {
			return nil, err
		}
		if len(privileges) > 0 {
			request.PrivilegeID = &privileges[0].ID
		}
	}
	return request, nil
}

func (s *postgres) Find(ctx context.Context, f Filter) ([]*models.Request, error) {
	return s.requests(ctx, s.conn.Reader(pgtx.Replica), "Find secret access approval requests", `SELECT `+requestColumns+`
		FROM approval_requests WHERE "projectId" = @projectId AND type = @type
		AND (@policyId::text IS NULL OR "policyId"::text = @policyId)
		AND (@requesterId::text IS NULL OR "requesterId"::text = @requesterId)
		AND (@envSlug::text IS NULL OR "requestData" #>> '{requestData,permissions,0,2,environment}' = @envSlug)
		ORDER BY "createdAt" DESC`,
		pgx.NamedArgs{"projectId": f.ProjectID, "type": secretAccessType, "policyId": f.PolicyID, "requesterId": f.RequesterID, "envSlug": f.EnvSlug})
}

func (s *postgres) FindPending(ctx context.Context, policyID, requesterID string) ([]*models.Request, error) {
	return s.requests(ctx, s.conn.Reader(pgtx.Replica), "Find pending secret access approval requests", `SELECT `+requestColumns+`
		FROM approval_requests WHERE "policyId"::text = @policyId AND "requesterId"::text = @requesterId AND type = @type
		AND status = 'pending' AND ("expiresAt" IS NULL OR "expiresAt" > @now)`,
		pgx.NamedArgs{"policyId": policyID, "requesterId": requesterID, "type": secretAccessType, "now": time.Now()})
}

func (s *postgres) grants(ctx context.Context, reader pg.Querier, requestIDs []string) ([]models.Grant, error) {
	rows, err := reader.Query(ctx, `SELECT id::text, "requestId"::text, status, "revokedByUserId"::text, "revokedAt", "createdAt",
		"isBreakGlass", "bypassReason" FROM approval_request_grants WHERE "requestId"::text = ANY(@ids) AND type = @type
		ORDER BY "createdAt" DESC`, pgx.NamedArgs{"ids": requestIDs, "type": secretAccessType})
	if err != nil {
		return nil, errutil.DatabaseErr("Find secret access grants by request ids").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Grant, error) {
		var g models.Grant
		return g, row.Scan(&g.ID, &g.RequestID, &g.Status, &g.RevokedByUserID, &g.RevokedAt, &g.CreatedAt, &g.IsBreakGlass, &g.BypassReason)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find secret access grants by request ids").WithErr(err)
	}
	return out, nil
}

func (s *postgres) GrantsByRequestIDs(ctx context.Context, requestIDs []string) ([]models.Grant, error) {
	if len(requestIDs) == 0 {
		return nil, nil
	}
	return s.grants(ctx, s.conn.Reader(pgtx.Replica), requestIDs)
}

func (s *postgres) ApprovalsByRequestIDs(ctx context.Context, requestIDs []string) ([]models.Approval, error) {
	if len(requestIDs) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT st."requestId"::text, a."approverUserId"::text, a.decision, a."createdAt"
		FROM approval_request_approvals a JOIN approval_request_steps st ON a."stepId" = st.id
		WHERE st."requestId"::text = ANY(@ids) ORDER BY a."createdAt" ASC`, pgx.NamedArgs{"ids": requestIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Find approvals by request ids").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Approval, error) {
		var a models.Approval
		return a, row.Scan(&a.RequestID, &a.ApproverUserID, &a.Decision, &a.CreatedAt)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find approvals by request ids").WithErr(err)
	}
	return out, nil
}

func (s *postgres) PrivilegesByGrantIDs(ctx context.Context, grantIDs []string) ([]models.Privilege, error) {
	if len(grantIDs) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT id::text, "grantId"::text, "actorUserId"::text, "projectId",
		"isTemporary", "temporaryMode", "temporaryRange", "temporaryAccessStartTime", "temporaryAccessEndTime", permissions
		FROM additional_privileges WHERE "grantId"::text = ANY(@ids)`, pgx.NamedArgs{"ids": grantIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Find additional privileges by grant ids").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Privilege, error) {
		var p models.Privilege
		return p, row.Scan(&p.ID, &p.GrantID, &p.ActorUserID, &p.ProjectID, &p.IsTemporary, &p.TemporaryMode, &p.TemporaryRange,
			&p.TemporaryAccessStartTime, &p.TemporaryAccessEndTime, &p.Permissions)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find additional privileges by grant ids").WithErr(err)
	}
	return out, nil
}

func (s *postgres) GroupMembers(ctx context.Context, groupIDs []string) ([]models.GroupMember, error) {
	if len(groupIDs) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT "groupId"::text, "userId"::text FROM user_group_membership
		WHERE "groupId"::text = ANY(@ids)`, pgx.NamedArgs{"ids": groupIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Find group members").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.GroupMember, error) {
		var m models.GroupMember
		return m, row.Scan(&m.GroupID, &m.UserID)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find group members").WithErr(err)
	}
	return out, nil
}

func (s *postgres) UsersByIDs(ctx context.Context, userIDs []string) ([]models.User, error) {
	if len(userIDs) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id::text, email, username, "firstName", "lastName" FROM users
		WHERE id::text = ANY(@ids)`, pgx.NamedArgs{"ids": userIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Find users by ids").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.User, error) {
		var u models.User
		return u, row.Scan(&u.ID, &u.Email, &u.Username, &u.FirstName, &u.LastName)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find users by ids").WithErr(err)
	}
	return out, nil
}

func (s *postgres) OrgMemberships(ctx context.Context, orgID string, userIDs []string) ([]models.OrgMembership, error) {
	if len(userIDs) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT "actorUserId"::text, "isActive" FROM memberships
		WHERE scope = 'organization' AND "scopeOrgId"::text = @orgId AND "actorUserId"::text = ANY(@ids)`,
		pgx.NamedArgs{"orgId": orgID, "ids": userIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("Find org membership activity").WithErr(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.OrgMembership, error) {
		var m models.OrgMembership
		return m, row.Scan(&m.UserID, &m.IsActive)
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Find org membership activity").WithErr(err)
	}
	return out, nil
}
