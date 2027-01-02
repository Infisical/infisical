package service

import (
	"context"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// AuditDetails ports $describeRequestForAudit.
type AuditDetails struct {
	PolicyName     string
	RequesterName  string
	RequesterEmail string
	Environment    string
	SecretPath     string
}

type DelegatedResult struct {
	Request               models.Legacy
	ProjectID             string
	DelegatedApprovalType string
	AuditDetails
}

// RetryDelegatedDispatch sends a request that failed to reach its external approval system again.
func (s *Service) RetryDelegatedDispatch(ctx context.Context, actor *auth.Identity, requestID string) (*DelegatedResult, error) {
	request, checker, err := s.requestWithPermission(ctx, actor, requestID)
	if err != nil {
		return nil, err
	}
	if !isRequester(request, actor) {
		if err := checker.AssertReadApprovalRequests(); err != nil {
			return nil, err
		}
	}
	details, err := s.describeForAudit(ctx, request)
	if err != nil {
		return nil, err
	}
	policy, err := s.deps.Delegated.Retry(ctx, request.ID)
	if err != nil {
		return nil, err
	}
	legacy, err := s.toLegacy(ctx, request)
	if err != nil {
		return nil, err
	}
	legacy.PolicyID = &policy.PolicyID
	return &DelegatedResult{Request: legacy, ProjectID: request.ProjectID, DelegatedApprovalType: policy.Type, AuditDetails: *details}, nil
}

// CancelDelegatedDispatch withdraws a pending request from its external approval system.
func (s *Service) CancelDelegatedDispatch(ctx context.Context, actor *auth.Identity, requestID string) (*DelegatedResult, error) {
	request, checker, err := s.requestWithPermission(ctx, actor, requestID)
	if err != nil {
		return nil, err
	}
	if !isRequester(request, actor) {
		if err := checker.AssertEditSecretApproval(); err != nil {
			return nil, err
		}
	}
	delegated, err := s.deps.Delegated.IsDelegated(ctx, request.ID)
	if err != nil {
		return nil, err
	}
	if !delegated {
		return nil, errutil.BadRequest("Access request with ID '%s' is not reviewed in an external approval system. Reject it instead.", requestID)
	}
	details, err := s.describeForAudit(ctx, request)
	if err != nil {
		return nil, err
	}
	var cancelled *Cancelled
	if request.PolicyID != nil {
		if cancelled, err = s.deps.Delegated.Cancel(ctx, request.ID); err != nil {
			return nil, err
		}
	}
	if cancelled == nil {
		return nil, errutil.BadRequest("Only pending requests can be cancelled")
	}
	closed := *request
	closed.Status, closed.UpdatedAt = cancelled.Status, cancelled.UpdatedAt
	legacy, err := s.toLegacy(ctx, &closed)
	if err != nil {
		return nil, err
	}
	return &DelegatedResult{Request: legacy, ProjectID: request.ProjectID, AuditDetails: *details}, nil
}

func (s *Service) requestWithPermission(ctx context.Context, actor *auth.Identity, requestID string) (*models.Request, Checker, error) {
	request, err := s.findRequest(ctx, requestID)
	if err != nil {
		return nil, nil, err
	}
	checker, err := s.deps.Permissions.Resolve(ctx, actor, request.ProjectID)
	if err != nil {
		return nil, nil, err
	}
	return request, checker, nil
}

func isRequester(request *models.Request, actor *auth.Identity) bool {
	return request.RequesterID != nil && *request.RequesterID == actor.ActorID.String()
}

func (s *Service) describeForAudit(ctx context.Context, request *models.Request) (*AuditDetails, error) {
	const deleted = "The policy associated with this access request has been deleted."
	if request.PolicyID == nil {
		return nil, errutil.BadRequest("%s", deleted)
	}
	policy, err := s.deps.Policies.FindByID(ctx, *request.PolicyID)
	if err != nil {
		return nil, err
	}
	if policy == nil {
		return nil, errutil.NotFound("%s", deleted)
	}
	data := models.ParseData(request.RequestData)
	var scope *models.Scope
	if data != nil {
		scope = models.ReadRequestedScope(data.Permissions)
	}
	if scope == nil {
		return nil, errutil.BadRequest("No permission provided")
	}
	return &AuditDetails{PolicyName: policy.Name(), RequesterName: request.RequesterName, RequesterEmail: request.RequesterEmail,
		Environment: scope.EnvSlug, SecretPath: scope.SecretPath}, nil
}
