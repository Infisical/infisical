package service

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/errutil"
)

type CreateInput struct {
	ProjectSlug    string
	Permissions    json.RawMessage
	IsTemporary    bool
	TemporaryRange *string
	Note           *string
}

type Created struct {
	Request   models.Legacy
	ProjectID string
}

// Create opens an access request for the actor. Anyone in the project may ask; the policy decides who approves.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, in *CreateInput) (*Created, error) {
	project, err := s.deps.Projects.FindBySlug(ctx, actor.OrgID, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("Project with slug '%s' not found", in.ProjectSlug)
	}
	if _, err := s.deps.Permissions.Resolve(ctx, actor, project.ID); err != nil {
		return nil, err
	}
	allowed, err := s.deps.Plans.AllowsSecretApproval(ctx, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if !allowed {
		return nil, errutil.BadRequest("Failed to create access approval request due to plan restriction. Upgrade plan to create access approval request.")
	}
	requesterID := actor.ActorID.String()
	users, err := s.deps.Store.UsersByIDs(ctx, []string{requesterID})
	if err != nil {
		return nil, err
	}
	if len(users) == 0 {
		return nil, errutil.Forbidden("User not found")
	}
	requester := users[0]
	if project.UpgradeInProgress {
		return nil, errutil.BadRequest("Project is currently being upgraded, and secrets cannot be written. Please try again")
	}

	scope, err := models.VerifyRequestedPermissions(in.Permissions)
	if err != nil {
		return nil, err
	}
	if !models.IsRequestableSecretPath(scope.SecretPath) {
		return nil, errutil.BadRequest("Secret path '%s' is not valid. Use a path like '/folder/subfolder', with no trailing '/', empty, '.' or '..' folder names, or spaces around folder names.", scope.SecretPath)
	}
	environment, err := s.findEnvironment(ctx, project.ID, scope.EnvSlug)
	if err != nil {
		return nil, err
	}
	if environment == nil {
		return nil, errutil.NotFound("Environment with slug '%s' not found", scope.EnvSlug)
	}
	inputs, err := json.Marshal(map[string]any{"envId": environment.ID, "secretPath": scope.SecretPath,
		"permissions": in.Permissions, "isTemporary": in.IsTemporary})
	if err != nil {
		return nil, errutil.InternalServer("Failed to encode access request").WithErr(err)
	}
	policyID, err := s.deps.Approvals.MatchPolicy(ctx, project.ID, inputs)
	if err != nil {
		return nil, err
	}
	noPolicy := errutil.NotFound("Access requests aren't enabled for secret path '%s' in environment '%s'. Ask a project admin to add an access policy that covers this path.", scope.SecretPath, environment.Name)
	if policyID == nil {
		return nil, noPolicy
	}
	policy, err := s.deps.Policies.FindByID(ctx, *policyID)
	if err != nil {
		return nil, err
	}
	if policy == nil {
		return nil, noPolicy
	}

	data := models.Data{Permissions: in.Permissions, IsTemporary: in.IsTemporary, TemporaryRange: in.TemporaryRange}
	if in.IsTemporary && in.TemporaryRange == nil {
		return nil, errutil.BadRequest("A temporary range is required for temporary requests")
	}
	constraints := policy.Constraints()
	if constraints.MaxTimePeriod != nil && *constraints.MaxTimePeriod != "" && !withinMaxPeriod(in.TemporaryRange, *constraints.MaxTimePeriod) {
		return nil, errutil.BadRequest("Requested access time range is limited to %s by policy", *constraints.MaxTimePeriod)
	}
	if constraints.RequireJustification && (in.Note == nil || strings.TrimSpace(*in.Note) == "") {
		return nil, errutil.BadRequest("Policy '%s' requires a note explaining why you need access. Add a note and submit the request again.", policy.Name())
	}

	hasGrant, err := s.deps.Approvals.HasActiveGrant(ctx, actor, project.ID, inputs)
	if err != nil {
		return nil, err
	}
	if hasGrant {
		return nil, errutil.BadRequest("You already have an active privilege with the same criteria")
	}
	pending, err := s.deps.Store.FindPending(ctx, policy.ID().String(), requesterID)
	if err != nil {
		return nil, err
	}
	for _, request := range pending {
		if models.SameAccessCriteria(models.ParseData(request.RequestData), in.Permissions, in.IsTemporary) {
			return nil, errutil.BadRequest("You already have a pending access request with the same criteria")
		}
	}

	var expiresAt *time.Time
	if raw := constraints.RequestExpirationTime; raw != nil && *raw != "" {
		if ms, ok := config.ParseMs(*raw); ok {
			at := time.Now().Add(time.Duration(ms) * time.Millisecond)
			expiresAt = &at
		}
	}
	payload, err := json.Marshal(data)
	if err != nil {
		return nil, errutil.InternalServer("Failed to encode access request").WithErr(err)
	}
	var justification *string
	if in.Note != nil && *in.Note != "" {
		justification = in.Note
	}
	requestID, err := s.deps.Approvals.Open(ctx, OpenInput{
		ProjectID: project.ID, OrgID: actor.OrgID.String(), PolicyID: policy.ID().String(), PolicyName: policy.Name(),
		PolicyUpdatedAt: policy.Record().UpdatedAt, RequestData: payload, Justification: justification, ExpiresAt: expiresAt,
		RequesterUserID: requesterID, RequesterName: displayName(requester), RequesterEmail: contactEmail(requester),
	})
	if err != nil {
		return nil, err
	}
	// TODO(port): notifications — notify the first step's approvers (notifySecretAccessStepApprovers) and queue the
	// secrets.access-request.modified "created" webhook as TS $queueAccessRequestWebhook does.
	legacy, err := s.legacy(ctx, requestID)
	if err != nil {
		return nil, err
	}
	return &Created{Request: legacy, ProjectID: project.ID}, nil
}

func (s *Service) findEnvironment(ctx context.Context, projectID, slug string) (*Environment, error) {
	environments, err := s.deps.Environments.ListForProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	for i := range environments {
		if environments[i].Slug == slug {
			return &environments[i], nil
		}
	}
	return nil, nil
}

// withinMaxPeriod ports ms(temporaryRange) > ms(maxTimePeriod), where an unparsable side compares as NaN.
func withinMaxPeriod(temporaryRange *string, maxPeriod string) bool {
	if temporaryRange == nil || *temporaryRange == "" {
		return false
	}
	requested, okRequested := config.ParseMs(*temporaryRange)
	maximum, okMax := config.ParseMs(maxPeriod)
	return !okRequested || !okMax || requested <= maximum
}

func displayName(u models.User) string {
	name := strings.TrimSpace(valueOf(u.FirstName) + " " + valueOf(u.LastName))
	if name == "" {
		return u.Username
	}
	return name
}

func contactEmail(u models.User) string {
	if u.Email != nil && *u.Email != "" {
		return *u.Email
	}
	return u.Username
}

func valueOf(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
