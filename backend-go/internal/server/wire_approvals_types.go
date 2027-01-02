package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type approvalTypeAccess struct {
	project approvalProjectRoles
	conn    pgtx.Conn
	tx      pgtx.Runner[pgtx.Conn]
}

func registerApprovalTypes(w *Wiring, svc *service.Service, policies store.PolicyStore) {
	a := approvalTypeAccess{project: approvalProjectRoles{w.Services.Platform.Permission}, conn: pgtx.PoolConn(w.Infra.DB)}
	a.tx = pgtx.NewRunner(w.Infra.DB, func(conn pgtx.Conn) pgtx.Conn { return conn })
	application, signer, folder := a.application(), a.signer(), a.folder()
	for _, kind := range []models.PolicyType{
		models.PolicyTypePamAccess, models.PolicyTypeCertRequest, models.PolicyTypeCertRevocation,
		models.PolicyTypeCertDeletion, models.PolicyTypeCertCodeSigning, models.PolicyTypeSecretChange, models.PolicyTypeSecretAccess,
	} {
		t := service.Type{
			Name: string(kind),
			ValidatePolicyInput: func(conditions, constraints json.RawMessage) error {
				return service.ProductPolicyValidation(kind, conditions, constraints)
			},
			MatchPolicy: func(ctx context.Context, projectID string, inputs json.RawMessage) (*models.Policy, error) {
				return service.MatchProductPolicy(ctx, policies, kind, projectID, inputs)
			},
		}
		if kind.IsPKI() {
			t.AssertWithinLimit = a.pkiCap(w)
		}
		switch kind {
		case models.PolicyTypeCertRequest, models.PolicyTypeCertRevocation, models.PolicyTypeCertDeletion:
			t.Scopes = []service.Scope{application}
			t.ProjectWide = kind == models.PolicyTypeCertRequest
			if t.ProjectWide {
				t.MergeConstraints = service.MergeCertificateRequestConstraints
			} else {
				scope := application.Type
				t.RequiredScope = &scope
			}
			t.AssertPlanAllows = certificateApprovalPlan(w)
			a.setEligibility(&t, "certificate-application", func(slug string) bool {
				return slug == "admin" || slug == "operator" || (t.ProjectWide && slug == "auditor")
			})
			t.ValidateRequest = func(context.Context, *models.Request) error {
				return errutil.NotImplemented("The certificate approval outcome is not available yet")
			}
		case models.PolicyTypeCertCodeSigning:
			t.ProjectWide = true
			t.Scopes = []service.Scope{signer}
			t.CanSelfApprove = rejectSelfApproval("You cannot approve your own signing request")
			t.ValidateConstraints = service.ValidateSigningRequest
			t.AssertCanSubmit = func(ctx context.Context, actor *auth.Identity, projectID string) error {
				ok, err := a.project.CanProject(ctx, actor, projectID, "sign", "code-signers")
				return approvalScopeAllowed(ok, err, "sign", "code-signers")
			}
			t.PrepareGrant = func(_ context.Context, request *models.Request, _ *string) (service.GrantSpec, error) {
				return service.PrepareSigningGrant(request.Payload(), time.Now())
			}
			t.MatchesGrant = service.SigningGrantMatches
			t.GrantHasStarted = service.SigningGrantHasStarted
			t.AssertCanWithdraw = assertSignerRequestWithdrawable
			a.setEligibility(&t, "pki-signer", func(slug string) bool { return slug == "admin" || slug == "operator" })
		case models.PolicyTypePamAccess:
			t.AutoApproval = models.AutoApprovalFeatures{Enabled: true, DevicePosture: true}
			t.Scopes = []service.Scope{folder}
			t.OnePerScope, t.SupportsBreakGlass, t.RequireCurrentPolicy = true, true, true
			t.NoMatchMessage = "No approval configuration found for this folder"
			t.ReviewRefusal = "You are no longer an eligible approver for this folder"
			t.PolicyGoneRefusal = "Approval policy no longer exists for this folder"
			t.CanSelfApprove = rejectSelfApproval("You cannot approve your own request")
			t.ValidateConstraints = service.ValidatePAMRequest
			t.AssertCanCreate = a.createPAMRequest
			t.AssertCanRevoke = a.revokePAMGrant
			t.ValidateRequest = a.validatePAMRequest
			t.CanBreakGlass = a.canBreakGlass
			t.PrepareGrant = a.preparePAMGrant
			t.MatchesGrant = service.PAMGrantMatches
			a.setEligibility(&t, "pam-folder", pamMemberRole)
			t.DescribeIneligible = func(_ context.Context, _ service.ScopeTarget, _ []models.Approver, as string) (string, error) {
				if as == "bypasser" {
					return "Break-glass users must be members of the folder", nil
				}
				return "Approvers must be members of the folder", nil
			}
		case models.PolicyTypeSecretChange:
			t.ProjectWide = true
			t.ValidateRequest = func(context.Context, *models.Request) error {
				return errutil.NotImplemented("Revisable secret change approvals are not available yet")
			}
		case models.PolicyTypeSecretAccess:
			t.ProjectWide = true
			t.MatchPolicy = a.matchSecretAccess(policies)
			t.ValidateConstraints = service.ValidateSecretAccessRequest
			t.MatchesGrant = service.SecretAccessGrantMatches
			t.CancelMessage = "This is a secret access request. Manage it from the access requests instead."
			t.RevokeMessage = "This grant is for a secret access request. Revoke it from the access request instead."
			t.PrepareGrant = func(_ context.Context, request *models.Request, _ *string) (service.GrantSpec, error) {
				return service.PrepareSecretAccessGrant(request.Payload(), time.Now())
			}
			t.ApplyGrantInTx = func(ctx context.Context, tx *pgtx.Tx, request *models.Request, grant *models.Grant) error {
				return a.applySecretAccessGrant(ctx, tx, request, grant, Resolve[*accessservice.Privileges](w, PrivilegesServiceName))
			}
			t.RequesterCanReject = true
			t.AnnounceEachStep = true
		}
		svc.RegisterType(&t)
	}
}

type approvalGrantPrivileges interface {
	CreateForGrant(context.Context, *pgtx.Tx, accessmodels.GrantPrivilegeInput) (*accessmodels.Privilege, error)
}

func (a approvalTypeAccess) applySecretAccessGrant(ctx context.Context, tx *pgtx.Tx, request *models.Request, grant *models.Grant, privileges approvalGrantPrivileges) error {
	requester := request.Requester().UserID
	if requester == nil {
		return errutil.NotFound("The user who created this access request no longer exists")
	}
	userID, err := uuid.Parse(*requester)
	if err != nil {
		return errutil.DatabaseErr("Invalid stored secret access requester").WithErr(err)
	}
	var payload struct {
		Permissions json.RawMessage `json:"permissions"`
		Range       string          `json:"temporaryRange"`
	}
	if err := json.Unmarshal(grant.Attributes(), &payload); err != nil {
		return errutil.DatabaseErr("Invalid secret access request data").WithErr(err)
	}
	if _, err := casl.UnpackRules(payload.Permissions); err != nil {
		return errutil.BadRequest("Invalid secret access permissions")
	}
	return a.tx.Within(tx).Run(ctx, func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
		// TODO(port): access-control. Use its membership lock when ported.
		args := pgx.NamedArgs{"project": request.ProjectID(), "user": userID}
		const reachesProject = `("actorUserId" = @user OR "actorGroupId" IN
			(SELECT "groupId" FROM user_group_membership WHERE "userId" = @user))`
		rows, err := conn.Writer().Query(ctx, `SELECT id FROM memberships WHERE scope = 'project'
			AND "scopeProjectId" = @project AND `+reachesProject+` ORDER BY id FOR UPDATE`, args)
		if err != nil {
			return errutil.DatabaseErr("Lock user project memberships").WithErr(err)
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		if err != nil {
			return errutil.DatabaseErr("Lock user project memberships").WithErr(err)
		}
		var stillReaches bool
		if len(ids) != 0 {
			err = conn.Writer().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships WHERE id = ANY($1::uuid[])
				AND ("actorUserId" = $2 OR "actorGroupId" IN (SELECT "groupId" FROM user_group_membership WHERE "userId" = $2)))`,
				ids, userID).Scan(&stillReaches)
			if err != nil {
				return errutil.DatabaseErr("Recheck user project memberships").WithErr(err)
			}
		}
		if !stillReaches {
			return errutil.BadRequest("The user who created this access request is no longer a member of this project, so access cannot be granted.")
		}
		record := grant.Record()
		var window *accessmodels.Window
		if record.ExpiresAt != nil {
			started := time.Now()
			if record.CreatedAt != nil {
				started = *record.CreatedAt
			}
			window = &accessmodels.Window{Range: payload.Range, StartsAt: started, EndsAt: *record.ExpiresAt}
		}
		_, err = privileges.CreateForGrant(ctx, tx, accessmodels.GrantPrivilegeInput{
			ProjectID: request.ProjectID(), UserID: userID, GrantID: uuid.MustParse(grant.ID()),
			Name: "requested-privilege-" + nanoid.AlphaNumeric(12), PackedRules: payload.Permissions, Window: window,
		})
		return err
	})
}

func (a approvalTypeAccess) matchSecretAccess(policies store.PolicyStore) func(context.Context, string, json.RawMessage) (*models.Policy, error) {
	return func(ctx context.Context, projectID string, raw json.RawMessage) (*models.Policy, error) {
		var input struct {
			EnvironmentID uuid.UUID `json:"envId"`
			Path          string    `json:"secretPath"`
		}
		if json.Unmarshal(raw, &input) != nil || input.EnvironmentID == uuid.Nil || input.Path == "" {
			return nil, errutil.BadRequest("Invalid secret access policy inputs")
		}
		list, err := policies.ListByScope(ctx, store.PolicyFilter{Type: string(models.PolicyTypeSecretAccess), ProjectID: projectID, Scope: store.AnyScope()})
		if err != nil || len(list) == 0 {
			return nil, err
		}
		ids := make([]string, 0, len(list))
		byID := make(map[string]*models.Policy, len(list))
		for _, policy := range list {
			ids = append(ids, policy.ID())
			byID[policy.ID()] = policy
		}
		rows, err := a.conn.Reader(pgtx.Replica).Query(ctx, `SELECT "policyId"::text, "secretPath"
			FROM approval_policy_secret_environments WHERE "envId" = $1 AND "policyId" = ANY($2::uuid[])`, input.EnvironmentID, ids)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to load secret access policy paths").WithErr(err)
		}
		paths, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (service.SecretAccessPolicyPath, error) {
			var entry service.SecretAccessPolicyPath
			var id string
			err := row.Scan(&id, &entry.Path)
			entry.Policy = byID[id]
			return entry, err
		})
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to load secret access policy paths").WithErr(err)
		}
		return service.MatchSecretAccessPath(paths, input.Path), nil
	}
}

func rejectSelfApproval(message string) func(context.Context, *models.Request) error {
	return func(context.Context, *models.Request) error { return errutil.BadRequest("%s", message) }
}

func approvalScopeAllowed(allowed bool, err error, action, subject string) error {
	if err != nil || allowed {
		return err
	}
	return errutil.PermissionDenied(action, subject, nil)
}

// TODO(port): cert-manager. Replace the application read and roles with application permission service.
func (a approvalTypeAccess) application() service.Scope {
	read := func(ctx context.Context, actor *auth.Identity, projectID, id string) (bool, error) {
		return a.allowedResourceRole(ctx, actor, projectID, "certificate-application", id, applicationMemberRole)
	}
	admin := func(ctx context.Context, actor *auth.Identity, projectID, id string) (bool, error) {
		return a.allowedResourceRole(ctx, actor, projectID, "certificate-application", id, adminRole)
	}
	return service.Scope{
		Type: models.PolicyScopePkiApplication,
		ResolveProjectID: func(ctx context.Context, id string) (string, error) {
			return approvalScopeProject(ctx, a.conn, `SELECT "projectId" FROM pki_applications WHERE id = $1`, id, "Application "+id+" not found")
		},
		CanReadRequests: read,
		CanReadGrants:   read,
		AssertCanManagePolicies: func(ctx context.Context, actor *auth.Identity, projectID, id string, action models.PolicyManagementAction) error {
			can := admin
			if action == models.PolicyActionRead {
				can = read
			}
			ok, err := can(ctx, actor, projectID, id)
			return approvalScopeAllowed(ok, err, string(action), "approval-policies")
		},
		AssertCanRevokeGrants: func(ctx context.Context, actor *auth.Identity, projectID, id string) error {
			ok, err := admin(ctx, actor, projectID, id)
			return approvalScopeAllowed(ok, err, "revoke", "approval-request-grants")
		},
	}
}

func (a approvalTypeAccess) signer() service.Scope {
	projectRead := func(subject string) func(context.Context, *auth.Identity, string, string) (bool, error) {
		return func(ctx context.Context, actor *auth.Identity, projectID, _ string) (bool, error) {
			return a.project.CanProject(ctx, actor, projectID, "read", subject)
		}
	}
	return service.Scope{
		Type: models.PolicyScopeSigner,
		ResolveProjectID: func(context.Context, string) (string, error) {
			return "", errutil.BadRequest("Unsupported scope: pki-signer")
		},
		AssertCanManagePolicies: func(ctx context.Context, actor *auth.Identity, projectID, _ string, action models.PolicyManagementAction) error {
			ok, err := a.project.HasProjectRole(ctx, actor, projectID, "admin")
			if err != nil {
				return err
			}
			if !ok {
				return errutil.Forbidden("User has insufficient privileges")
			}
			if action == models.PolicyActionDelete {
				return errutil.BadRequest("This approval policy belongs to a code signing signer and is removed with it. Delete the signer instead, or change its approvals from the signer.")
			}
			return nil
		},
		CanReadRequests: projectRead("approval-requests"),
		CanReadGrants:   projectRead("approval-request-grants"),
	}
}

// TODO(port): pam. Delegate these scope checks to the PAM permission service.
func (a approvalTypeAccess) folder() service.Scope {
	audit := func(slug string) bool { return slug == "admin" || slug == "auditor" }
	read := func(ctx context.Context, actor *auth.Identity, projectID, id string) (bool, error) {
		return a.allowedResourceRole(ctx, actor, projectID, "pam-folder", id, audit)
	}
	return service.Scope{
		Type: models.PolicyScopePamFolder,
		ResolveProjectID: func(ctx context.Context, id string) (string, error) {
			return approvalScopeProject(ctx, a.conn, `SELECT "projectId" FROM pam_folders WHERE id = $1`, id, "Folder not found")
		},
		CanReadRequests: read,
		CanReadGrants:   read,
		AssertCanManagePolicies: func(ctx context.Context, actor *auth.Identity, projectID, id string, action models.PolicyManagementAction) error {
			allows, verb := adminRole, "manage"
			if action == models.PolicyActionRead {
				allows, verb = audit, "view"
			}
			ok, err := a.allowedResourceRole(ctx, actor, projectID, "pam-folder", id, allows)
			if err != nil || ok {
				return err
			}
			return errutil.Forbidden("You are not authorized to %s this folder's approval configuration", verb)
		},
	}
}

type approvalPAMAccount struct {
	service.PAMSubject
	RequiresApproval bool            `json:"requires-approval"`
	AllowBreakGlass  bool            `json:"allow-break-glass"`
	RequireReason    bool            `json:"require-reason"`
	MaxDuration      int             `json:"max-access-duration"`
	DevicePosture    json.RawMessage `json:"device-posture"`
}

// TODO(port): pam. Replace the account/template read with the PAM account reader.
func (a approvalTypeAccess) pamAccount(ctx context.Context, projectID string, payload json.RawMessage) (*approvalPAMAccount, error) {
	account := &approvalPAMAccount{}
	if json.Unmarshal(payload, &account.PAMSubject) != nil || account.AccountID == "" || account.FolderID == "" {
		return nil, errutil.BadRequest("This request is missing the account it was raised for")
	}
	var config []byte
	// Recheck current account and template configuration, not a stale replica.
	err := a.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT t.policies FROM pam_accounts a LEFT JOIN pam_account_templates t ON t.id = a."templateId"
		WHERE a.id = $1 AND a."projectId" = $2 AND a."folderId" = $3
	`, account.AccountID, projectID, account.FolderID).Scan(&config)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errutil.NotFound("Account not found")
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to look up PAM account").WithErr(err)
	}
	if len(config) > 0 {
		if err := json.Unmarshal(config, account); err != nil {
			return nil, errutil.DatabaseErr("Invalid PAM account template policies").WithErr(err)
		}
	}
	return account, nil
}

func (a approvalTypeAccess) pamAccountRole(ctx context.Context, actor *auth.Identity, projectID string, account *approvalPAMAccount, allows func(string) bool) (bool, error) {
	ok, err := a.allowedResourceRole(ctx, actor, projectID, "pam-folder", account.FolderID, allows)
	if err != nil || ok {
		return ok, err
	}
	return a.allowedResourceRole(ctx, actor, projectID, "pam-account", account.AccountID, allows)
}

func (account *approvalPAMAccount) allowsAccess(slug string) bool {
	return slug == "admin" || slug == "operator" || (slug == "connector" && account.AccessType != "credential")
}

func (a approvalTypeAccess) createPAMRequest(ctx context.Context, actor *auth.Identity, policy *models.Policy, input *service.CreateRequestInput) error {
	if err := a.project.AssertProjectAccess(ctx, actor, policy.ProjectID()); err != nil {
		return err
	}
	account, err := a.pamAccount(ctx, policy.ProjectID(), input.RequestData)
	if err != nil {
		return err
	}
	if input.Scope != models.PolicyScopePamFolder || input.ScopeID != account.FolderID {
		return errutil.BadRequest("Account does not belong to this folder")
	}
	ok, err := a.pamAccountRole(ctx, actor, policy.ProjectID(), account, account.allowsAccess)
	if err != nil {
		return err
	}
	if !ok {
		return errutil.Forbidden("You are not authorized to access this account")
	}
	if !account.RequiresApproval {
		if account.AccessType == "credential" {
			return errutil.BadRequest("This account does not require approval to view its credentials")
		}
		return errutil.BadRequest("This account does not require approval")
	}
	if err := account.assertPostureAvailable(); err != nil {
		return err
	}
	if account.AccessType == "credential" {
		return errutil.NotImplemented("PAM credential availability checks are not available yet")
	}
	var data struct {
		Reason   string `json:"reason"`
		Duration string `json:"duration"`
	}
	if err := json.Unmarshal(input.RequestData, &data); err != nil {
		return errutil.BadRequest("Invalid PAM approval request")
	}
	if account.RequireReason && data.Reason == "" {
		return errutil.BadRequest("A reason is required for this account")
	}
	if duration, _ := models.ParseDuration(data.Duration); account.accessCap() > 0 && duration > account.accessCap() {
		return errutil.BadRequest("Requested duration exceeds the account's maximum access duration")
	}
	requests, err := store.NewRequestStore(a.conn).ListPendingByRequester(ctx, string(models.PolicyTypePamAccess), policy.ProjectID(),
		store.RequesterFilter{ID: actor.ActorID.String(), IsMachineIdentity: actor.Actor == auth.ActorTypeIdentity})
	if err != nil {
		return err
	}
	subject := account.PAMSubject
	if subject.AccessType == "" {
		subject.AccessType = "session"
	}
	raw, err := json.Marshal(subject)
	if err != nil {
		return err
	}
	for _, request := range requests {
		if service.PAMGrantMatches(request.Payload(), raw) {
			if subject.AccessType == "credential" {
				return errutil.BadRequest("You already have a pending credential request for this account")
			}
			return errutil.BadRequest("You already have a pending request for this account")
		}
	}
	return nil
}

func (account *approvalPAMAccount) assertPostureAvailable() error {
	if len(account.DevicePosture) > 0 && string(account.DevicePosture) != "null" {
		return errutil.NotImplemented("PAM device posture verification is not available yet")
	}
	return nil
}

func (account *approvalPAMAccount) accessCap() time.Duration {
	if account.RequiresApproval && account.MaxDuration >= 60 && account.MaxDuration <= 604800 {
		return time.Duration(account.MaxDuration) * time.Second
	}
	return 0
}

func (a approvalTypeAccess) validatePAMRequest(ctx context.Context, request *models.Request) error {
	_, err := a.pamAccount(ctx, request.ProjectID(), request.Payload())
	return err
}

func (a approvalTypeAccess) preparePAMGrant(ctx context.Context, request *models.Request, _ *string) (service.GrantSpec, error) {
	account, err := a.pamAccount(ctx, request.ProjectID(), request.Payload())
	if err != nil {
		return service.GrantSpec{}, err
	}
	if err := account.assertPostureAvailable(); err != nil {
		return service.GrantSpec{}, err
	}
	return service.PreparePAMGrant(request.Payload(), account.accessCap(), time.Now())
}

func (a approvalTypeAccess) canBreakGlass(ctx context.Context, actor *auth.Identity, policy *models.Policy, request *models.Request, reviewer models.ApproverIdentity) (bool, error) {
	if !policy.AllowsBypassBy(reviewer) || !policy.NamesBypasser(reviewer) {
		return false, nil
	}
	account, err := a.pamAccount(ctx, request.ProjectID(), request.Payload())
	if err != nil || !account.RequiresApproval || !account.AllowBreakGlass {
		return false, err
	}
	ok, err := a.allowedResourceRole(ctx, actor, request.ProjectID(), "pam-folder", account.FolderID, pamMemberRole)
	if err != nil || !ok {
		return false, err
	}
	return a.pamAccountRole(ctx, actor, request.ProjectID(), account, account.allowsAccess)
}

func (a approvalTypeAccess) revokePAMGrant(ctx context.Context, actor *auth.Identity, grant *models.Grant, request *models.Request) error {
	if err := a.project.AssertProjectAccess(ctx, actor, grant.ProjectID()); err != nil {
		return err
	}
	if request != nil {
		account, err := a.pamAccount(ctx, grant.ProjectID(), request.Payload())
		if err == nil {
			ok, err := a.pamAccountRole(ctx, actor, grant.ProjectID(), account, adminRole)
			return approvalScopeAllowed(ok, err, "revoke-grants", "pam-resource")
		}
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != 404 {
			return err
		}
	}
	ok, err := a.project.HasProjectRole(ctx, actor, grant.ProjectID(), "admin")
	if err != nil || ok {
		return err
	}
	return errutil.Forbidden("You are not authorized to revoke this approval")
}

func approvalScopeProject(ctx context.Context, conn pgtx.Conn, query, id, missing string) (string, error) {
	var projectID string
	err := conn.Reader(pgtx.Replica).QueryRow(ctx, query, id).Scan(&projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.NotFound("%s", missing)
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to look up approval scope").WithErr(err)
	}
	return projectID, nil
}

func adminRole(slug string) bool { return slug == "admin" }

func applicationMemberRole(slug string) bool {
	return slug == "admin" || slug == "operator" || slug == "auditor"
}

func pamMemberRole(slug string) bool { return applicationMemberRole(slug) || slug == "connector" }

func (a approvalTypeAccess) allowedResourceRole(ctx context.Context, actor *auth.Identity, projectID, resource, id string, allows func(string) bool) (bool, error) {
	isAdmin, err := a.project.HasProjectRole(ctx, actor, projectID, "admin")
	if err != nil {
		return false, err
	}
	// Resource OAuth scopes are not represented by the Go permission service.
	if actor.AuthMode == auth.AuthModeOAuth {
		return false, errutil.NotImplemented("Approval resource permissions for OAuth are not available yet")
	}
	if isAdmin && allows("admin") {
		return true, nil
	}
	holder := accessmodels.Actor{Kind: accessmodels.ActorKind(actor.Actor), ID: actor.ActorID}
	grants, err := accessstore.NewGrantsPostgres(a.conn).FindActorGrants(ctx, holder, accessmodels.ResourceScope(actor.OrgID, projectID, resource, id))
	if err != nil {
		return false, err
	}
	for _, grant := range grants.DistinctActiveRoleGrants(nil, time.Now()) {
		if slug, ok := grant.BuiltInSlug(); ok && allows(slug) {
			return true, nil
		}
	}
	return false, nil
}

func (a approvalTypeAccess) setEligibility(t *service.Type, resource string, allows func(string) bool) {
	filter := func(ctx context.Context, conn pgtx.Conn, target service.ScopeTarget, named []models.Approver) ([]models.Approver, error) {
		if target.ScopeID == nil || len(named) == 0 {
			return named, nil
		}
		var eligible []models.Approver
		for _, entry := range named {
			var found bool
			err := conn.Reader(pgtx.Primary).QueryRow(ctx, `
				SELECT EXISTS (SELECT 1 FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
					WHERE m.scope = 'resource' AND m."scopeOrgId" = @org AND m."scopeProjectId" = @project
					AND m."scopeResourceType" = @type AND m."scopeResourceId" = @id AND m."isActive"
					AND r.role = ANY(@roles::text[]) AND
					(NOT r."isTemporary" OR (r."temporaryAccessStartTime" <= now() AND r."temporaryAccessEndTime" > now()))
					AND ((@isGroup AND m."actorGroupId" = @actor) OR (NOT @isGroup AND
						(m."actorUserId" = @actor OR m."actorGroupId" IN
							(SELECT "groupId" FROM user_group_membership WHERE "userId" = @actor)))))
				`, pgx.NamedArgs{"org": target.OrgID, "project": target.ProjectID, "type": resource, "id": target.ScopeID,
				"roles": approvalRoleSlugs(allows), "isGroup": entry.IsGroup(), "actor": entry.ID}).Scan(&found)
			if err != nil {
				return nil, errutil.DatabaseErr("Failed to check approval eligibility").WithErr(err)
			}
			if found {
				eligible = append(eligible, entry)
			}
		}
		return eligible, nil
	}
	t.FilterActiveApprovers = func(ctx context.Context, target service.ScopeTarget, named []models.Approver) ([]models.Approver, error) {
		return filter(ctx, a.conn, target, named)
	}
	t.FilterReviewers = func(ctx context.Context, tx *pgtx.Tx, target service.ScopeTarget, named []models.Approver) (eligible []models.Approver, err error) {
		if tx == nil {
			return filter(ctx, a.conn, target, named)
		}
		err = a.tx.Within(tx).Run(ctx, func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
			eligible, err = filter(ctx, conn, target, named)
			return err
		})
		return eligible, err
	}
}

func approvalRoleSlugs(allows func(string) bool) []string {
	var roles []string
	for _, role := range []string{"admin", "operator", "auditor", "connector"} {
		if allows(role) {
			roles = append(roles, role)
		}
	}
	return roles
}

func certificateApprovalPlan(w *Wiring) func(context.Context, *auth.Identity, string) error {
	return func(ctx context.Context, actor *auth.Identity, _ string) error {
		plan := Resolve[*licenseservice.Service](w, licenseServiceName).GetPlan(ctx, actor.OrgID.String())
		if !plan.Has(license.FeaturePkiApprovals) {
			return errutil.BadRequest("Failed to create certificate approval policy due to plan restriction. Upgrade plan to use certificate approvals.")
		}
		return nil
	}
}

func (a approvalTypeAccess) pkiCap(w *Wiring) func(context.Context, *auth.Identity) error {
	return func(ctx context.Context, actor *auth.Identity) error {
		plan := Resolve[*licenseservice.Service](w, licenseServiceName).GetPlan(ctx, actor.OrgID.String())
		limits := license.ResourceLimitsFromPlan(plan)
		if limits.Max(license.ResourcePkiApprovalPoliciesPerOrg) == nil {
			return nil
		}
		root := actor.RootOrgID
		if root == uuid.Nil {
			root = actor.OrgID
		}
		// A cap check must see policies just committed.
		var count int
		err := a.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*) FROM approval_policies p
			JOIN projects j ON p."projectId" = j.id JOIN organizations o ON j."orgId" = o.id
			WHERE j.type = 'certificate-manager' AND j."deleteAfter" IS NULL
			AND (o.id = $1 OR o."rootOrgId" = $1) AND p."scopeType" IS DISTINCT FROM $2
			AND p.type = ANY($3::text[])`, root, models.PolicyScopeSigner,
			[]string{string(models.PolicyTypeCertRequest), string(models.PolicyTypeCertRevocation), string(models.PolicyTypeCertDeletion), string(models.PolicyTypeCertCodeSigning)}).Scan(&count)
		if err != nil {
			return errutil.DatabaseErr("Failed to count certificate approval policies").WithErr(err)
		}
		return limits.AssertWithin(license.ResourcePkiApprovalPoliciesPerOrg, count, 1, func(maximum int) string {
			return fmt.Sprintf("Your organization already has the maximum of %d certificate approval policies. Delete policies you no longer use before creating another.", maximum)
		})
	}
}
