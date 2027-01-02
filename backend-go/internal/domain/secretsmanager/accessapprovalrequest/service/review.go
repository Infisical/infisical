package service

import (
	"context"
	"slices"
	"strings"

	policymodels "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

const minBypassReason = 10

type ReviewInput struct {
	Approve      bool
	BypassReason *string
}

// Review is the reviewer row TS returns, plus what the audit log needs.
type Review struct {
	ID             string
	RequestID      string
	ReviewerUserID string
	Decision       Decision
	ProjectID      string
	PolicyID       string
	IsBypass       bool
}

// Review records the actor's decision on a pending request, or approves it outright on a break-glass bypass.
func (s *Service) Review(ctx context.Context, actor *auth.Identity, requestID string, in ReviewInput) (*Review, error) {
	request, err := s.findRequest(ctx, requestID)
	if err != nil {
		return nil, err
	}
	if _, err := s.deps.Permissions.Resolve(ctx, actor, request.ProjectID); err != nil {
		return nil, err
	}
	onlyNoAccess, err := s.deps.Roles.OnlyNoAccess(ctx, actor, request.ProjectID)
	if err != nil {
		return nil, err
	}
	if onlyNoAccess {
		return nil, errutil.Forbidden("You are not authorized to review this request")
	}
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
	if policy.DelegatedApproval() != nil {
		return nil, errutil.BadRequest("Access request with ID '%s' is reviewed in an external approval system and cannot be approved or rejected in Infisical. Cancel it, or wait for that system to decide.", requestID)
	}
	if request.RequesterID == nil {
		return nil, errutil.NotFound("The user who created this access request no longer exists")
	}
	if models.Status(request.Status) != models.StatusPending {
		return nil, errutil.BadRequest("The request has been closed")
	}
	if models.IsExpired(request.ExpiresAt, s.deps.Now()) {
		if err := s.deps.Reviews.ExpireIfOverdue(ctx, requestID); err != nil {
			return nil, err
		}
		return nil, errutil.BadRequest("This access request has expired and can no longer be reviewed")
	}
	if in.Approve {
		if err := assertPolicyStillCovers(policy, request); err != nil {
			return nil, err
		}
	}

	actorID := actor.ActorID.String()
	isSelfReview := actorID == *request.RequesterID
	isBreakGlass := in.BypassReason != nil
	if isBreakGlass && !in.Approve {
		return nil, errutil.BadRequest("A bypass reason can only be provided when approving a request")
	}
	if isSelfReview && in.Approve && !policy.Constraints().AllowedSelfApprovals && !isBreakGlass {
		return nil, errutil.BadRequest("Failed to review access approval request. Users are not authorized to review their own request.")
	}
	groupIDs, err := s.deps.Groups.ActorGroupIDs(ctx, actor)
	if err != nil {
		return nil, err
	}
	project, err := s.deps.Projects.FindByID(ctx, request.ProjectID)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("The project associated with this access request was not found.")
	}
	review := &Review{RequestID: requestID, ReviewerUserID: actorID, ProjectID: request.ProjectID, PolicyID: policy.ID().String()}

	if isBreakGlass {
		reason := strings.TrimSpace(*in.BypassReason)
		if len([]rune(reason)) < minBypassReason {
			return nil, errutil.BadRequest("A bypass reason of at least 10 characters is required to bypass approvals")
		}
		if actor.Actor != auth.ActorTypeUser || !isSelfReview {
			return nil, errutil.Forbidden("You are not permitted to bypass approval on this request")
		}
		decision, err := s.deps.Reviews.BreakGlass(ctx, actor, requestID, reason)
		if err != nil {
			return nil, err
		}
		// TODO(port): notifications — notify bypassers (notifySecretAccessBypass) and queue the reviewed webhook.
		review.ID, review.Decision, review.IsBypass = decision.ID, *decision, true
		return review, nil
	}

	step, err := s.deps.Reviews.CurrentStep(ctx, requestID)
	if err != nil {
		return nil, err
	}
	if step == nil {
		return nil, errutil.BadRequest("Current step not found")
	}
	isSelfRejection := isSelfReview && !in.Approve
	if !isSelfRejection && !slices.Contains(step.ApproverUserIDs, actorID) &&
		!slices.ContainsFunc(step.ApproverGroupIDs, func(id string) bool { return slices.Contains(groupIDs, id) }) {
		return nil, errutil.BadRequest("You are not a reviewer in this step")
	}
	if slices.Contains(step.ReviewedBy, actorID) {
		return nil, errutil.BadRequest("You have already reviewed this request")
	}
	decide := s.deps.Reviews.Reject
	if in.Approve {
		decide = s.deps.Reviews.Approve
	}
	decision, err := decide(ctx, actor, requestID)
	if err != nil {
		return nil, err
	}
	// TODO(port): notifications — notify the next step's approvers and queue the reviewed webhook.
	review.ID, review.Decision = decision.ID, *decision
	return review, nil
}

func assertPolicyStillCovers(policy *policymodels.Policy, request *models.Request) error {
	data := models.ParseData(request.RequestData)
	var scope *models.Scope
	if data != nil {
		scope = models.ReadRequestedScope(data.Permissions)
	}
	if scope == nil {
		return errutil.BadRequest("No permission provided")
	}
	if !slices.ContainsFunc(policy.Environments(), func(e policymodels.Environment) bool { return e.Slug == scope.EnvSlug }) {
		return errutil.BadRequest("The policy is no longer attached to environment '%s'.", scope.EnvSlug)
	}
	if !casl.IsGlobSubsetOfGlob(policy.SecretPath(), scope.SecretPath) {
		return errutil.BadRequest("The policy no longer covers secret path '%s'.", scope.SecretPath)
	}
	return nil
}
