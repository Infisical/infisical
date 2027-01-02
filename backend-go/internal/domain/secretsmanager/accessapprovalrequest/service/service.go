// Package service ports the legacy access request routes onto secret-access requests of the shared approvals
// domain. Requests, reviews and grants are owned by approvals; this service checks the legacy rules and
// permissions, and shapes approvals' rows into the legacy contract.
package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/google/uuid"

	policymodels "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Project struct {
	ID    string
	Name  string
	OrgID string
	// UpgradeInProgress is a v1 project mid-upgrade, which refuses writes.
	UpgradeInProgress bool
}

type Plans interface {
	AllowsSecretApproval(ctx context.Context, orgID string) (bool, error)
}

// OpenInput is a request checked against the policy as it was at PolicyUpdatedAt.
type OpenInput struct {
	ProjectID       string
	OrgID           string
	PolicyID        string
	PolicyName      string
	PolicyUpdatedAt time.Time
	RequestData     json.RawMessage
	Justification   *string
	ExpiresAt       *time.Time
	RequesterUserID string
	RequesterName   string
	RequesterEmail  string
}

type Approvals interface {
	// MatchPolicy returns the ID of the secret access policy covering the inputs, or nil.
	MatchPolicy(ctx context.Context, projectID string, inputs json.RawMessage) (*string, error)
	// HasActiveGrant reports whether the actor already holds a live grant matching the inputs.
	HasActiveGrant(ctx context.Context, actor *auth.Identity, projectID string, inputs json.RawMessage) (bool, error)
	// Open creates the request, and its delegated request when the policy has an external reviewer, in one
	// transaction that first confirms the policy is unchanged. It returns the request ID.
	Open(ctx context.Context, in OpenInput) (string, error)
}

type Projects interface {
	// FindBySlug returns the org's project with the slug, or nil.
	FindBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*Project, error)
	FindByID(ctx context.Context, projectID string) (*Project, error)
}

type Roles interface {
	// OnlyNoAccess reports an actor whose every active project role is the built-in no-access role.
	OnlyNoAccess(ctx context.Context, actor *auth.Identity, projectID string) (bool, error)
}

// Step is the step of a request awaiting decisions.
type Step struct {
	ApproverUserIDs  []string
	ApproverGroupIDs []string
	ReviewedBy       []string
}

// Decision is a review recorded on a request.
type Decision struct {
	ID        string
	Status    string
	CreatedAt time.Time
}

type Reviews interface {
	// CurrentStep returns the step in progress read from the primary, or nil.
	CurrentStep(ctx context.Context, requestID string) (*Step, error)
	Approve(ctx context.Context, actor *auth.Identity, requestID string) (*Decision, error)
	Reject(ctx context.Context, actor *auth.Identity, requestID string) (*Decision, error)
	BreakGlass(ctx context.Context, actor *auth.Identity, requestID, reason string) (*Decision, error)
	ExpireIfOverdue(ctx context.Context, requestID string) error
}

// Checker answers the permission questions the access request routes ask of the actor's secrets permission.
type Checker interface {
	CanReadApprovalRequests() bool
	// CanManageMemberPrivileges reports Member AssignAdditionalPrivileges or the legacy GrantPrivileges on the user.
	CanManageMemberPrivileges(userEmail string) bool
	AssertReadApprovalRequests() error
	AssertEditSecretApproval() error
}

type Permissions interface {
	// Resolve loads the actor's secrets permission in a project, failing when the actor has no access to it.
	Resolve(ctx context.Context, actor *auth.Identity, projectID string) (Checker, error)
}

type Policies interface {
	// FindForProject returns the project's secret access policies.
	FindForProject(ctx context.Context, projectID string) ([]*policymodels.Policy, error)
	FindByID(ctx context.Context, policyID string) (*policymodels.Policy, error)
}

type Groups interface {
	// ActorGroupIDs returns the groups of the org the actor belongs to.
	ActorGroupIDs(ctx context.Context, actor *auth.Identity) ([]string, error)
}

type Grants interface {
	// RevokeActive revokes the grant and deletes its additional privilege in one transaction; false when it was no longer active.
	RevokeActive(ctx context.Context, grantID, revokedByUserID string) (bool, error)
}

type Environment struct {
	ID   string
	Slug string
	Name string
}

type Environments interface {
	ListForProject(ctx context.Context, projectID string) ([]Environment, error)
}

// DelegatedStatus is where a request stands in the external approval system that reviews it.
type DelegatedStatus struct {
	RequestID    string
	Status       string
	StatusReason *string
	Provider     any
}

type Delegated interface {
	ListRequests(ctx context.Context, requestIDs []string) ([]DelegatedStatus, error)
	IsDelegated(ctx context.Context, requestID string) (bool, error)
	// Retry dispatches a failed delegated request again and returns its delegated policy.
	Retry(ctx context.Context, requestID string) (*DelegatedPolicy, error)
	// Cancel closes a pending delegated request, returning nil when it was no longer pending.
	Cancel(ctx context.Context, requestID string) (*Cancelled, error)
}

type DelegatedPolicy struct {
	PolicyID string
	Type     string
}

type Cancelled struct {
	Status    string
	UpdatedAt time.Time
}

type Deps struct {
	Store        store.Store
	Projects     Projects
	Permissions  Permissions
	Policies     Policies
	Environments Environments
	Delegated    Delegated
	Groups       Groups
	Grants       Grants
	Roles        Roles
	Plans        Plans
	Approvals    Approvals
	Reviews      Reviews
	Now          func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

func (s *Service) projectBySlug(ctx context.Context, actor *auth.Identity, slug string) (*Project, Checker, error) {
	project, err := s.deps.Projects.FindBySlug(ctx, actor.OrgID, slug)
	if err != nil {
		return nil, nil, err
	}
	if project == nil {
		return nil, nil, errutil.NotFound("Project with slug '%s' not found", slug)
	}
	checker, err := s.deps.Permissions.Resolve(ctx, actor, project.ID)
	if err != nil {
		return nil, nil, err
	}
	return project, checker, nil
}
