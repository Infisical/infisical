package server

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/pam/accessrequest/handler"
	"github.com/infisical/api/internal/domain/pam/accessrequest/models"
	"github.com/infisical/api/internal/domain/pam/accessrequest/service"
	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var h *handler.Handler
	approvals := &pamAccessApprovals{}
	RegisterDomain(Domain{
		Name: "pam/accessrequest",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			access := approvalTypeAccess{project: approvalProjectRoles{w.Services.Platform.Permission}, conn: conn}
			svc := service.New(ctx, w.Logger, &service.Deps{
				Membership: pamProductMembership{w.Services.Platform.Permission},
				Accounts:   pamRequestAccounts{conn},
				Access:     pamRequestAccess{access: access, approvals: approvals},
				Directory:  pamRequestDirectory{conn},
				Approvals:  approvals,
			})
			h = handler.New(svc, pamAccessRequestAudit{w.Services.Platform.AuditLog}, pamProjectMiddleware(w))
			return nil
		},
		Mount: func(w *Wiring) {
			approvals.Service = Resolve[*approvalservice.Service](w, "platform/approvals")
			w.Router.Route("/api/v1/pam/access-requests", h.Register)
		},
	})
}

// pamAccessApprovals is filled in at Mount, once the approvals domain has been built.
type pamAccessApprovals struct{ *approvalservice.Service }

// pamRequestAccounts reads pam_accounts, pam_folders and pam_account_templates directly.
// TODO(port): pam-core — replace with the PAM account and folder services once they are ported.
type pamRequestAccounts struct{ conn pgtx.Conn }

const pamRequestAccountSelect = `
	SELECT a.id, a."projectId", a.name, a."folderId", f.name, t.type, t.policies
	FROM pam_accounts a
	LEFT JOIN pam_folders f ON f.id = a."folderId"
	LEFT JOIN pam_account_templates t ON t.id = a."templateId"`

type pamTemplatePolicies struct {
	RequiresApproval bool `json:"requires-approval"`
	AllowBreakGlass  bool `json:"allow-break-glass"`
	MaxDuration      *int `json:"max-access-duration"`
}

func scanPAMRequestAccount(row pgx.Row) (*models.Account, error) {
	var a models.Account
	var projectID *string
	var policies []byte
	if err := row.Scan(&a.ID, &projectID, &a.Name, &a.FolderID, &a.FolderName, &a.AccountType, &policies); err != nil {
		return nil, err
	}
	if projectID != nil {
		a.ProjectID = *projectID
	}
	var p pamTemplatePolicies
	if len(policies) > 0 && json.Unmarshal(policies, &p) == nil && p.RequiresApproval {
		a.AllowBreakGlass = p.AllowBreakGlass
		a.MaxAccessDurationSeconds = p.MaxDuration
	}
	return &a, nil
}

func (p pamRequestAccounts) FindAccount(ctx context.Context, id string) (*models.Account, error) {
	account, err := scanPAMRequestAccount(p.conn.Reader(pgtx.Replica).QueryRow(ctx, pamRequestAccountSelect+` WHERE a.id = $1`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errutil.NotFound("Account not found")
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find PAM account").WithErr(err)
	}
	return account, nil
}

func (p pamRequestAccounts) FindAccountByPath(ctx context.Context, projectID string, path models.AccountPath) (*models.Account, error) {
	var folderID string
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT id FROM pam_folders WHERE "projectId" = $1 AND name = $2 LIMIT 1`, projectID, path.Folder).Scan(&folderID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errutil.NotFound("Folder '%s' not found", path.Folder)
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find PAM folder").WithErr(err)
	}
	account, err := scanPAMRequestAccount(p.conn.Reader(pgtx.Replica).QueryRow(ctx,
		pamRequestAccountSelect+` WHERE a."folderId" = $1 AND a.name = $2 LIMIT 1`, folderID, path.Account))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errutil.NotFound("Account '%s' not found in folder '%s'", path.Account, path.Folder)
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find PAM account").WithErr(err)
	}
	return account, nil
}

func (p pamRequestAccounts) ListAccounts(ctx context.Context, ids []string) ([]models.Account, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, pamRequestAccountSelect+` WHERE a.id = ANY($1::uuid[])`, ids)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM accounts").WithErr(err)
	}
	defer rows.Close()
	var out []models.Account
	for rows.Next() {
		a, err := scanPAMRequestAccount(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to list PAM accounts").WithErr(err)
		}
		out = append(out, *a)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM accounts").WithErr(err)
	}
	return out, nil
}

func (p pamRequestAccounts) FolderNames(ctx context.Context, ids []string) (map[string]string, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id, name FROM pam_folders WHERE id = ANY($1::uuid[])`, ids)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list PAM folders").WithErr(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, errutil.DatabaseErr("Failed to list PAM folders").WithErr(err)
		}
		out[id] = name
	}
	return out, rows.Err()
}

// pamRequestAccess checks PAM resource roles through the approvals PAM type's role lookup.
// TODO(port): pam-core — replace with the PAM permission service once it is ported.
type pamRequestAccess struct {
	access    approvalTypeAccess
	approvals *pamAccessApprovals
}

func (p pamRequestAccess) subject(account *models.Account, accessType models.AccessType) *approvalPAMAccount {
	subject := &approvalPAMAccount{}
	subject.AccountID, subject.AccessType = account.ID, string(accessType)
	if account.FolderID != nil {
		subject.FolderID = *account.FolderID
	}
	return subject
}

func (p pamRequestAccess) AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, account *models.Account, accessType models.AccessType) error {
	subject := p.subject(account, accessType)
	ok, err := p.access.pamAccountRole(ctx, actor, projectID, subject, subject.allowsAccess)
	if err != nil {
		return err
	}
	if !ok {
		action := "launch-sessions"
		if accessType == models.AccessCredential {
			action = "view-credentials"
		}
		return errutil.PermissionDenied(action, "pam-resource", []any{})
	}
	return nil
}

func (p pamRequestAccess) AssertBreakGlassEligible(ctx context.Context, actor *auth.Identity, projectID string, account *models.Account, accessType models.AccessType) error {
	policyType := string(approvalmodels.PolicyTypePamAccess)
	policy, err := p.approvals.MatchPolicy(ctx, policyType, projectID, mustJSON(map[string]string{"accountId": account.ID, "folderId": *account.FolderID}))
	if err != nil {
		return err
	}
	if policy == nil {
		return errutil.Forbidden("Approval policy no longer exists for this folder")
	}
	if actor.Actor != auth.ActorTypeUser {
		return errutil.Forbidden("Only users can break glass on an access request")
	}
	if !account.AllowBreakGlass {
		return errutil.Forbidden("Break-glass is not enabled for '%s'. Ask a PAM admin to turn on the Allow Break-Glass policy on its template.", account.Name)
	}
	bypassable, err := p.approvals.GetBypassableScopeIDs(ctx, actor, policyType, approvalmodels.PolicyScopePamFolder, []string{*account.FolderID})
	if err != nil {
		return err
	}
	if len(bypassable) == 0 {
		return errutil.Forbidden("You are not a break-glass user for this folder")
	}
	member, err := p.access.allowedResourceRole(ctx, actor, projectID, "pam-folder", *account.FolderID, pamMemberRole)
	if err != nil {
		return err
	}
	if !member {
		return errutil.Forbidden("You are not a member of this folder")
	}
	return p.AssertAccountAccess(ctx, actor, projectID, account, accessType)
}

func mustJSON(v any) json.RawMessage {
	out, _ := json.Marshal(v)
	return out
}

// pamRequestDirectory reads users, identities and groups directly.
// TODO(port): platform-identity — replace with the user, identity and group services once they are ported.
type pamRequestDirectory struct{ conn pgtx.Conn }

func (d pamRequestDirectory) RequesterDisplay(ctx context.Context, actor *auth.Identity) (string, string, error) {
	id := actor.ActorID.String()
	if actor.Actor == auth.ActorTypeIdentity {
		var name *string
		err := d.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT name FROM identities WHERE id = $1`, id).Scan(&name)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return "", "", errutil.DatabaseErr("Failed to find identity").WithErr(err)
		}
		if name == nil || *name == "" {
			return id, "", nil
		}
		return *name, "", nil
	}
	var first, last, username, email *string
	err := d.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT "firstName", "lastName", username, email FROM users WHERE id = $1`, id).Scan(&first, &last, &username, &email)
	if errors.Is(err, pgx.ErrNoRows) {
		return id, "", nil
	}
	if err != nil {
		return "", "", errutil.DatabaseErr("Failed to find user").WithErr(err)
	}
	return userDisplayName(first, last, username, email, id), pamString(email), nil
}

func userDisplayName(first, last, username, email *string, fallback string) string {
	if name := strings.TrimSpace(pamString(first) + " " + pamString(last)); name != "" {
		return name
	}
	for _, candidate := range []string{pamString(username), pamString(email)} {
		if candidate != "" {
			return candidate
		}
	}
	return fallback
}

func pamString(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (d pamRequestDirectory) ApproverNames(ctx context.Context, approvers []approvalmodels.Approver) (map[approvalmodels.Approver]service.ApproverName, error) {
	var userIDs, groupIDs []string
	for _, a := range approvers {
		if a.IsGroup() {
			groupIDs = append(groupIDs, a.ID)
		} else {
			userIDs = append(userIDs, a.ID)
		}
	}
	out := map[approvalmodels.Approver]service.ApproverName{}
	rows, err := d.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT id, "firstName", "lastName", username, email FROM users WHERE id = ANY($1::uuid[])`, userIDs)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list users").WithErr(err)
	}
	for rows.Next() {
		var id string
		var first, last, username, email *string
		if err := rows.Scan(&id, &first, &last, &username, &email); err != nil {
			rows.Close()
			return nil, errutil.DatabaseErr("Failed to list users").WithErr(err)
		}
		user := approvalmodels.Approver{Type: approvalmodels.ApproverTypeUser, ID: id}
		out[user] = service.ApproverName{Name: userDisplayName(first, last, username, email, "Unknown user")}
	}
	rows.Close()
	rows, err = d.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT g.id, g.name, (SELECT count(*) FROM user_group_membership m WHERE m."groupId" = g.id AND NOT m."isPending")
		FROM groups g WHERE g.id = ANY($1::uuid[])`, groupIDs)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list groups").WithErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, name string
		var count int
		if err := rows.Scan(&id, &name, &count); err != nil {
			return nil, errutil.DatabaseErr("Failed to list groups").WithErr(err)
		}
		out[approvalmodels.Approver{Type: approvalmodels.ApproverTypeGroup, ID: id}] = service.ApproverName{Name: name, MemberCount: count}
	}
	return out, rows.Err()
}

type pamAccessRequestAudit struct{ audit *auditlog.Service }

func (a pamAccessRequestAudit) RecordRequestCreated(ctx context.Context, actor *auth.Identity, projectID string, created *service.Created, duration string, reason *string) error {
	rec := created.Request.Record()
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: projectID,
		Event: auditlog.Event{
			Type: auditlog.EventTypePamAccessRequestCreate,
			Metadata: auditlog.PamAccessRequestCreateEventMetadata{
				RequestID: rec.ID, AccountID: created.Account.ID, AccountName: &created.Account.Name,
				FolderID: pamString(created.Account.FolderID), FolderName: created.Account.FolderName,
				RequesterName: &rec.Requester.Name, RequesterEmail: &rec.Requester.Email,
				Duration: duration, AccessType: string(created.AccessType), Reason: reason,
			},
		},
	})
}

func (a pamAccessRequestAudit) RecordPolicyBypassed(ctx context.Context, actor *auth.Identity, projectID string, created *service.Created, duration, reason string) error {
	rec := created.Request.Record()
	grantID := ""
	if created.Bypass.Grant != nil {
		grantID = created.Bypass.Grant.ID()
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: projectID,
		Event: auditlog.Event{
			Type: auditlog.EventTypePamAccessPolicyBypassed,
			Metadata: auditlog.PamAccessPolicyBypassedEventMetadata{
				PolicyType: string(approvalmodels.PolicyTypePamAccess), PolicyID: rec.PolicyID,
				RequestID: rec.ID, GrantID: grantID, GranteeUserID: actor.ActorID.String(),
				GranteeName: &rec.Requester.Name, GranteeEmail: &rec.Requester.Email,
				AccountID: &created.Account.ID, FolderID: created.Account.FolderID, FolderName: created.Account.FolderName,
				ResourceName: created.Account.FolderName, AccountName: &created.Account.Name,
				AccessDuration: duration, BypassReason: reason, ApproverCount: created.Bypass.BypassedApproverCount,
			},
		},
	})
}
