package service

import (
	"context"
	"slices"

	policymodels "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Revoked is a revoked request and the project it belongs to, for the audit log.
type Revoked struct {
	Request   models.Legacy
	ProjectID string
}

// Revoke ends the grant of an approved request. Privilege managers and the policy's approvers may revoke.
func (s *Service) Revoke(ctx context.Context, actor *auth.Identity, requestID string) (*Revoked, error) {
	request, err := s.findRequest(ctx, requestID)
	if err != nil {
		return nil, err
	}
	if request.RequesterID == nil {
		return nil, errutil.NotFound("The user who created this access request no longer exists")
	}
	checker, err := s.deps.Permissions.Resolve(ctx, actor, request.ProjectID)
	if err != nil {
		return nil, err
	}
	users, err := s.deps.Store.UsersByIDs(ctx, []string{*request.RequesterID})
	if err != nil {
		return nil, err
	}
	if len(users) == 0 {
		return nil, errutil.NotFound("Target user not found")
	}
	var email string
	if users[0].Email != nil {
		email = *users[0].Email
	}
	var policy *policymodels.Policy
	if request.PolicyID != nil {
		if policy, err = s.deps.Policies.FindByID(ctx, *request.PolicyID); err != nil {
			return nil, err
		}
	}
	if !checker.CanManageMemberPrivileges(email) {
		isApprover := false
		if policy != nil {
			if isApprover, err = s.isPolicyApprover(ctx, actor, policy); err != nil {
				return nil, err
			}
		}
		if !isApprover {
			return nil, errutil.Forbidden("You do not have permission to revoke additional privileges for this user")
		}
	}
	if models.Status(request.Status) != models.StatusApproved || !request.Grant.IsActive() {
		return nil, errutil.BadRequest("Only approved requests can be revoked")
	}
	revoked, err := s.deps.Grants.RevokeActive(ctx, request.Grant.ID, actor.ActorID.String())
	if err != nil {
		return nil, err
	}
	if !revoked {
		return nil, errutil.BadRequest("Only approved requests can be revoked")
	}
	legacy, err := s.legacy(ctx, requestID)
	if err != nil {
		return nil, err
	}
	// TODO(port): webhook — queue the secrets.access-request.modified "revoked" webhook as TS $queueAccessRequestWebhook does.
	return &Revoked{Request: legacy, ProjectID: request.ProjectID}, nil
}

func (s *Service) findRequest(ctx context.Context, requestID string) (*models.Request, error) {
	request, err := s.deps.Store.FindByID(ctx, requestID)
	if err != nil {
		return nil, err
	}
	if request == nil {
		return nil, errutil.NotFound("Access request with ID '%s' not found", requestID)
	}
	return request, nil
}

// legacy ports toLegacyAccessApprovalRequest over a fresh read of the request.
func (s *Service) legacy(ctx context.Context, requestID string) (models.Legacy, error) {
	request, err := s.findRequest(ctx, requestID)
	if err != nil {
		return models.Legacy{}, err
	}
	return s.toLegacy(ctx, request)
}

func (s *Service) toLegacy(ctx context.Context, request *models.Request) (models.Legacy, error) {
	requestID := request.ID
	if request.PolicyID == nil {
		return models.Legacy{}, errutil.BadRequest("The policy associated with this access request has been deleted.")
	}
	if request.RequesterID == nil {
		return models.Legacy{}, errutil.NotFound("The user who created this access request no longer exists")
	}
	approvals, err := s.deps.Store.ApprovalsByRequestIDs(ctx, []string{requestID})
	if err != nil {
		return models.Legacy{}, err
	}
	var approvedByID *string
	for _, a := range approvals {
		if models.IsApprovedDecision(a.Decision) {
			approvedByID = &a.ApproverUserID
		}
	}
	legacy, ok := request.ToLegacy(approvedByID)
	if !ok {
		return models.Legacy{}, errutil.BadRequest("Access request with ID '%s' has malformed request data", requestID)
	}
	return legacy, nil
}

// isPolicyApprover ports isPolicySubjectMatch over the policy's approvers of every step.
func (s *Service) isPolicyApprover(ctx context.Context, actor *auth.Identity, policy *policymodels.Policy) (bool, error) {
	groupIDs, err := s.deps.Groups.ActorGroupIDs(ctx, actor)
	if err != nil {
		return false, err
	}
	actorID := actor.ActorID.String()
	for _, step := range policy.Record().Steps {
		for _, a := range step.Approvers {
			if (a.Type == policymodels.ApproverUser && a.ID == actorID) || (a.Type == policymodels.ApproverGroup && slices.Contains(groupIDs, a.ID)) {
				return true, nil
			}
		}
	}
	return false, nil
}
