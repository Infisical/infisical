// Package service is PAM's face on approval requests: it resolves the account a request names, raises the request
// on the account's folder policy through the approvals service, and adds the account and folder to the lists the
// dashboard shows. Approval rules (who may approve, break-glass, grants) stay in the approvals PAM type.
// Spec: createRequest, listRequests, listPendingMyApproval, getCount and getAccountApprovers in
// backend/src/ee/services/pam-access-request/pam-access-request-service.ts.
package service

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/infisical/api/internal/domain/pam/accessrequest/models"
	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type ProductMembership interface {
	VerifyProductMembership(ctx context.Context, actor *auth.Identity, projectID string) error
}

type Accounts interface {
	FindAccount(ctx context.Context, id string) (*models.Account, error)
	// FindAccountByPath fails with TS's folder or account not-found message when either is missing.
	FindAccountByPath(ctx context.Context, projectID string, path models.AccountPath) (*models.Account, error)
	// ListAccounts returns the accounts among ids, with their folder names and template types.
	ListAccounts(ctx context.Context, ids []string) ([]models.Account, error)
	FolderNames(ctx context.Context, ids []string) (map[string]string, error)
}

// AccountAccess checks the actor's PAM role on an account for the access type: LaunchSessions or ViewCredentials.
type AccountAccess interface {
	AssertAccountAccess(ctx context.Context, actor *auth.Identity, projectID string, account *models.Account, accessType models.AccessType) error
	AssertBreakGlassEligible(ctx context.Context, actor *auth.Identity, projectID string, account *models.Account, accessType models.AccessType) error
}

type Directory interface {
	// RequesterDisplay returns the name and email shown to approvers for the actor.
	RequesterDisplay(ctx context.Context, actor *auth.Identity) (name, email string, err error)
	ApproverNames(ctx context.Context, approvers []approvalmodels.Approver) (map[approvalmodels.Approver]ApproverName, error)
}

type ApproverName struct {
	Name        string
	MemberCount int
}

type Approvals interface {
	CreateRequest(ctx context.Context, actor *auth.Identity, policyType string, in *approvalservice.CreateRequestInput) (*approvalmodels.Request, error)
	BreakGlassRequest(ctx context.Context, actor *auth.Identity, policyType, requestID, bypassReason string) (approvalservice.DecisionResult, error)
	ListScopeRequests(ctx context.Context, actor *auth.Identity, policyType string, scope approvalmodels.PolicyScope, scopeID string, status *approvalmodels.RequestStatus, offset, limit int) ([]approvalservice.GrantedRequest, int, error)
	ListPendingForApprover(ctx context.Context, actor *auth.Identity, policyType string, scope approvalmodels.PolicyScope, projectID string, scopeID *string) ([]approvalservice.GrantedRequest, error)
	CountPendingForApprover(ctx context.Context, actor *auth.Identity, policyType string, scope approvalmodels.PolicyScope, projectID string) (int, bool, error)
	GetApproverRoster(ctx context.Context, actor *auth.Identity, policyType string, scope approvalmodels.PolicyScope, projectID, scopeID string, inputs json.RawMessage) (*approvalservice.ApproverRoster, error)
}

type Deps struct {
	Membership ProductMembership
	Accounts   Accounts
	Access     AccountAccess
	Directory  Directory
	Approvals  Approvals
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

var (
	policyType  = string(approvalmodels.PolicyTypePamAccess)
	folderScope = approvalmodels.PolicyScopePamFolder
)

type requestData struct {
	AccountID            string            `json:"accountId"`
	FolderID             string            `json:"folderId"`
	Reason               *string           `json:"reason,omitempty"`
	Duration             string            `json:"duration"`
	AccessType           models.AccessType `json:"accessType"`
	DeviceVerificationID *string           `json:"deviceVerificationId,omitempty"`
}

// Created is a new request with the account it names. Bypass is set when the requester broke glass.
type Created struct {
	Request    *approvalmodels.Request
	Account    *models.Account
	AccessType models.AccessType
	Bypass     *approvalservice.DecisionResult
}

func (s *Service) CreateRequest(ctx context.Context, actor *auth.Identity, projectID string, in *models.CreateInput) (*Created, error) {
	if err := in.Validate(); err != nil {
		return nil, err
	}
	reason := in.TrimmedReason()
	account, err := s.resolveAccount(ctx, projectID, in)
	if err != nil {
		return nil, err
	}
	if err := account.AssertInFolder(); err != nil {
		return nil, err
	}
	if in.BreakGlass {
		if err := s.deps.Access.AssertBreakGlassEligible(ctx, actor, projectID, account, in.AccessType); err != nil {
			return nil, err
		}
	}
	name, email, err := s.deps.Directory.RequesterDisplay(ctx, actor)
	if err != nil {
		return nil, err
	}
	data, err := json.Marshal(requestData{
		AccountID: account.ID, FolderID: *account.FolderID, Reason: reason, Duration: in.Duration,
		AccessType: in.AccessType, DeviceVerificationID: in.DeviceVerificationID,
	})
	if err != nil {
		return nil, err
	}
	var machineIdentityID *string
	if actor.Actor == auth.ActorTypeIdentity {
		id := actor.ActorID.String()
		machineIdentityID = &id
	}
	request, err := s.deps.Approvals.CreateRequest(ctx, actor, policyType, &approvalservice.CreateRequestInput{
		ScopeInput:  approvalservice.ScopeInput{Scope: folderScope, ScopeID: *account.FolderID},
		RequestData: data, Justification: reason, RequestDuration: in.Duration, MachineIdentityID: machineIdentityID,
		RequesterName: name, RequesterEmail: email,
		SkipApproverNotification: in.BreakGlass, SkipAutoApproval: in.BreakGlass,
	})
	if err != nil {
		return nil, err
	}
	created := &Created{Request: request, Account: account, AccessType: in.AccessType}
	if in.BreakGlass {
		result, err := s.deps.Approvals.BreakGlassRequest(ctx, actor, policyType, request.ID(), *reason)
		if err != nil {
			return nil, err
		}
		created.Request, created.Bypass = result.Request, &result
	}
	return created, nil
}

func (s *Service) resolveAccount(ctx context.Context, projectID string, in *models.CreateInput) (*models.Account, error) {
	var account *models.Account
	var err error
	if in.Path != nil {
		path, perr := models.ParseAccountPath(*in.Path)
		if perr != nil {
			return nil, perr
		}
		account, err = s.deps.Accounts.FindAccountByPath(ctx, projectID, path)
	} else {
		account, err = s.deps.Accounts.FindAccount(ctx, *in.AccountID)
	}
	if err != nil {
		return nil, err
	}
	if !account.BelongsTo(projectID) {
		return nil, errutil.NotFound("Account not found")
	}
	return account, nil
}

// RequestRow is a request as the dashboard lists it: the approvals request and grant plus the account it names.
type RequestRow struct {
	approvalservice.GrantedRequest
	AccountName              *string
	AccountType              *string
	FolderName               *string
	AccessType               models.AccessType
	MaxAccessDurationSeconds *int
}

func (s *Service) ListRequests(ctx context.Context, actor *auth.Identity, projectID, folderID string, status *string, offset, limit int) ([]RequestRow, int, error) {
	if err := s.deps.Membership.VerifyProductMembership(ctx, actor, projectID); err != nil {
		return nil, 0, err
	}
	var statusFilter *approvalmodels.RequestStatus
	if status != nil && *status != "" {
		st := approvalmodels.RequestStatus(*status)
		statusFilter = &st
	}
	requests, total, err := s.deps.Approvals.ListScopeRequests(ctx, actor, policyType, folderScope, folderID, statusFilter, offset, limit)
	if err != nil {
		return nil, 0, err
	}
	rows, err := s.decorate(ctx, requests)
	return rows, total, err
}

func (s *Service) ListPendingMyApproval(ctx context.Context, actor *auth.Identity, projectID string, folderID *string) ([]RequestRow, error) {
	if err := s.deps.Membership.VerifyProductMembership(ctx, actor, projectID); err != nil {
		return nil, err
	}
	requests, err := s.deps.Approvals.ListPendingForApprover(ctx, actor, policyType, folderScope, projectID, folderID)
	if err != nil {
		return nil, err
	}
	return s.decorate(ctx, requests)
}

func (s *Service) CountPendingMyApproval(ctx context.Context, actor *auth.Identity, projectID string) (count int, isApprover bool, err error) {
	if err := s.deps.Membership.VerifyProductMembership(ctx, actor, projectID); err != nil {
		return 0, false, err
	}
	return s.deps.Approvals.CountPendingForApprover(ctx, actor, policyType, folderScope, projectID)
}

func (s *Service) decorate(ctx context.Context, requests []approvalservice.GrantedRequest) ([]RequestRow, error) {
	datas := make([]requestData, len(requests))
	var accountIDs, folderIDs []string
	for i, r := range requests {
		_ = json.Unmarshal(r.Request.Payload(), &datas[i])
		if datas[i].AccountID != "" {
			accountIDs = append(accountIDs, datas[i].AccountID)
		}
		if datas[i].FolderID != "" {
			folderIDs = append(folderIDs, datas[i].FolderID)
		}
	}
	accountByID := map[string]models.Account{}
	folderNames := map[string]string{}
	if len(accountIDs) > 0 {
		accounts, err := s.deps.Accounts.ListAccounts(ctx, accountIDs)
		if err != nil {
			return nil, err
		}
		for _, a := range accounts {
			accountByID[a.ID] = a
		}
	}
	if len(folderIDs) > 0 {
		names, err := s.deps.Accounts.FolderNames(ctx, folderIDs)
		if err != nil {
			return nil, err
		}
		folderNames = names
	}
	rows := make([]RequestRow, 0, len(requests))
	for i, r := range requests {
		row := RequestRow{GrantedRequest: r, AccessType: datas[i].AccessType}
		if row.AccessType == "" {
			row.AccessType = models.AccessSession
		}
		if account, ok := accountByID[datas[i].AccountID]; ok {
			row.AccountName, row.AccountType, row.MaxAccessDurationSeconds = &account.Name, account.AccountType, account.MaxAccessDurationSeconds
		}
		if name, ok := folderNames[datas[i].FolderID]; ok {
			row.FolderName = &name
		}
		rows = append(rows, row)
	}
	return rows, nil
}

type RosterApprover struct {
	Type        approvalmodels.ApproverType
	Name        string
	MemberCount *int
}

type RosterStep struct {
	RequiredApprovals int
	Approvers         []RosterApprover
}

type Roster struct {
	Steps              []RosterStep
	AutoApprovalOnly   bool
	AutoApprovalInputs []approvalmodels.AutoApprovalInput
}

func (s *Service) GetAccountApprovers(ctx context.Context, actor *auth.Identity, projectID, accountID string, accessType models.AccessType) (*Roster, error) {
	if err := s.deps.Membership.VerifyProductMembership(ctx, actor, projectID); err != nil {
		return nil, err
	}
	account, err := s.deps.Accounts.FindAccount(ctx, accountID)
	if err != nil {
		return nil, err
	}
	if !account.BelongsTo(projectID) {
		return nil, errutil.NotFound("Account not found")
	}
	if err := s.deps.Access.AssertAccountAccess(ctx, actor, projectID, account, accessType); err != nil {
		return nil, err
	}
	empty := &Roster{Steps: []RosterStep{}, AutoApprovalInputs: []approvalmodels.AutoApprovalInput{}}
	if account.FolderID == nil {
		return empty, nil
	}
	inputs, err := json.Marshal(map[string]string{"accountId": account.ID, "accessType": string(accessType)})
	if err != nil {
		return nil, err
	}
	roster, err := s.deps.Approvals.GetApproverRoster(ctx, actor, policyType, folderScope, projectID, *account.FolderID, inputs)
	if err != nil {
		return nil, err
	}
	if len(roster.AutoApprovalInputs) > 0 {
		return nil, errutil.NotImplemented("Auto-approval input details are not available yet")
	}
	out := &Roster{Steps: []RosterStep{}, AutoApprovalOnly: roster.AutoApprovalOnly, AutoApprovalInputs: roster.AutoApprovalInputs}
	if len(roster.Steps) == 0 {
		return out, nil
	}
	var all []approvalmodels.Approver
	for _, step := range roster.Steps {
		all = append(all, step.Approvers...)
	}
	names, err := s.deps.Directory.ApproverNames(ctx, all)
	if err != nil {
		return nil, err
	}
	for _, step := range roster.Steps {
		rs := RosterStep{RequiredApprovals: step.RequiredApprovals, Approvers: make([]RosterApprover, 0, len(step.Approvers))}
		for _, a := range step.Approvers {
			entry := names[a]
			approver := RosterApprover{Type: a.Type, Name: entry.Name}
			if a.IsGroup() {
				count := entry.MemberCount
				approver.MemberCount = &count
				if approver.Name == "" {
					approver.Name = "Unknown group"
				}
			} else if approver.Name == "" {
				approver.Name = "Unknown user"
			}
			rs.Approvers = append(rs.Approvers, approver)
		}
		out.Steps = append(out.Steps, rs)
	}
	return out, nil
}
