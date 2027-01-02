// Package service reads secret change policies for the legacy secret approval policy routes.
package service

import (
	"context"
	"log/slog"
	"slices"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/fn"
)

type Action string

const ActionRead Action = "read"

type Checker interface {
	// Assert checks an action on the secret-approval subject.
	Assert(action Action) error
}

type Permissions interface {
	// Resolve loads the actor's secrets permission in a project, failing when the actor has no access to it.
	Resolve(ctx context.Context, actor *auth.Identity, projectID string) (Checker, error)
}

type Environments interface {
	FindIDBySlug(ctx context.Context, projectID, slug string) (*uuid.UUID, error)
}

type AutoApprovals interface {
	FindByPolicyIDs(ctx context.Context, policyIDs []string) (map[string]*approvalmodels.AutoApprovalConfig, error)
}

type Deps struct {
	Policies      store.Store
	Permissions   Permissions
	Environments  Environments
	AutoApprovals AutoApprovals
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

// WithAutoApproval pairs a policy with its stored auto-approval config; a nil config means none is stored.
type WithAutoApproval struct {
	Policy       *models.Policy
	AutoApproval *approvalmodels.AutoApprovalConfig
}

func (s *Service) withAutoApproval(ctx context.Context, policies []*models.Policy) ([]WithAutoApproval, error) {
	out := make([]WithAutoApproval, len(policies))
	if len(policies) == 0 {
		return out, nil
	}
	ids := make([]string, len(policies))
	for i, p := range policies {
		ids[i] = p.ID().String()
	}
	configs, err := s.deps.AutoApprovals.FindByPolicyIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	for i, p := range policies {
		out[i] = WithAutoApproval{Policy: p, AutoApproval: configs[ids[i]]}
	}
	return out, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string) ([]WithAutoApproval, error) {
	checker, err := s.deps.Permissions.Resolve(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionRead); err != nil {
		return nil, err
	}
	policies, err := s.deps.Policies.Find(ctx, store.Filter{ProjectID: &projectID})
	if err != nil {
		return nil, err
	}
	slices.SortStableFunc(policies, func(a, b *models.Policy) int { return a.CreatedAt().Compare(b.CreatedAt()) })
	return s.withAutoApproval(ctx, policies)
}

// Get scopes the lookup to the actor's organization, so another tenant's policy reads as not found.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, policyID string) (*WithAutoApproval, error) {
	policies, err := s.deps.Policies.Find(ctx, store.Filter{PolicyID: &policyID, OrganizationID: &actor.OrgID})
	if err != nil {
		return nil, err
	}
	if len(policies) == 0 {
		return nil, errutil.NotFound("Secret approval policy with ID '%s' not found", policyID)
	}
	checker, err := s.deps.Permissions.Resolve(ctx, actor, policies[0].ProjectID())
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionRead); err != nil {
		return nil, err
	}
	out, err := s.withAutoApproval(ctx, policies[:1])
	if err != nil {
		return nil, err
	}
	return &out[0], nil
}

// PolicyOfFolder returns the policy governing a folder, or nil. Any project member may ask.
func (s *Service) PolicyOfFolder(ctx context.Context, actor *auth.Identity, projectID, environment, secretPath string) (*models.Policy, error) {
	if _, err := s.deps.Permissions.Resolve(ctx, actor, projectID); err != nil {
		return nil, err
	}
	envID, err := s.deps.Environments.FindIDBySlug(ctx, projectID, environment)
	if err != nil {
		return nil, err
	}
	if envID == nil {
		return nil, errutil.NotFound("Environment with slug '%s' not found in project with ID %s", environment, projectID)
	}
	policies, err := s.deps.Policies.Find(ctx, store.Filter{EnvID: envID})
	if err != nil {
		return nil, err
	}
	return models.ResolveForPath(policies, fn.RemoveTrailingSlash(secretPath)), nil
}

// Board tells any project member whether a folder is governed and whether auto-approval rules exist; the rules
// themselves stay behind read on secret approvals.
func (s *Service) Board(ctx context.Context, actor *auth.Identity, projectID, environment, secretPath string) (*models.Policy, bool, error) {
	policy, err := s.PolicyOfFolder(ctx, actor, projectID, environment, secretPath)
	if err != nil || policy == nil {
		return nil, false, err
	}
	withRules, err := s.withAutoApproval(ctx, []*models.Policy{policy})
	if err != nil {
		return nil, false, err
	}
	return policy, withRules[0].AutoApproval.HasRules(), nil
}
