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
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

type Checker interface {
	// Assert checks an action on the secret-approval subject.
	Assert(action Action) error
	CanReadSecretImports(environment, secretPath string) bool
}

type Permissions interface {
	// Resolve loads the actor's secrets permission in a project, failing when the actor has no access to it.
	Resolve(ctx context.Context, actor *auth.Identity, projectID string) (Checker, error)
}

type Environments interface {
	FindIDBySlug(ctx context.Context, projectID, slug string) (*uuid.UUID, error)
	// FindBySlugs returns the project's environments among slugs.
	FindBySlugs(ctx context.Context, projectID string, slugs []string) ([]models.Environment, error)
}

type AutoApprovals interface {
	FindByPolicyIDs(ctx context.Context, policyIDs []string) (map[string]*approvalmodels.AutoApprovalConfig, error)
	// Validate checks a secret change auto-approval config against the project's members.
	Validate(ctx context.Context, orgID, projectID string, config *approvalmodels.AutoApprovalConfig) (*approvalmodels.AutoApprovalConfig, error)
}

type Projects interface {
	// Version returns the project's secrets version, or nil when the project does not exist.
	Version(ctx context.Context, projectID string) (*int, error)
}

type Plans interface {
	AllowsSecretApproval(ctx context.Context, orgID string) (bool, error)
}

type Users interface {
	// IDsByUsername returns the ids of the users among usernames, keyed by username.
	IDsByUsername(ctx context.Context, usernames []string) (map[string]string, error)
}

type Members interface {
	// EffectiveMembers returns which of the users (directly or through a group) and groups belong to the project.
	EffectiveMembers(ctx context.Context, orgID, projectID string, userIDs, groupIDs []string) (users, groups []string, err error)
}

type Limits interface {
	// AssertPoliciesPerEnvironment checks one more policy fits in an environment holding used; capped reports
	// whether the org has a limit at all.
	PoliciesPerEnvironmentCapped(ctx context.Context, orgID string) bool
	AssertPoliciesPerEnvironment(ctx context.Context, orgID string, used int, describe func(max int) string) error
}

// Lifecycle is the approvals domain's side of removing a policy, run in the caller's transaction.
type Lifecycle interface {
	// LockPolicy locks the policy row and reports whether it still exists.
	LockPolicy(ctx context.Context, tx *pgtx.Tx, policyID string) (bool, error)
	// DeletePolicy cancels the policy's pending requests, revokes its grants and deletes it.
	DeletePolicy(ctx context.Context, tx *pgtx.Tx, policyID string, revokedByUserID *string) error
}

type Alerts interface {
	DeleteForPolicy(ctx context.Context, tx *pgtx.Tx, policyID string) error
}

// ApprovalPolicies is the approvals domain's policy store, joined in the caller's transaction as TS does.
type ApprovalPolicies interface {
	FindByIDForUpdate(ctx context.Context, id string) (*approvalmodels.Policy, error)
	Create(ctx context.Context, policy *approvalmodels.Policy) (*approvalmodels.Policy, error)
	Save(ctx context.Context, policy *approvalmodels.Policy) (*approvalmodels.Policy, error)
}

type AutoApprovalWriter interface {
	Replace(ctx context.Context, policyID string, config *approvalmodels.AutoApprovalConfig) error
}

// Stores are the stores a policy write uses, bound to one transaction.
type Stores struct {
	Policies      store.Store
	Approvals     ApprovalPolicies
	AutoApprovals AutoApprovalWriter
}

type Deps struct {
	Policies      store.Store
	Tx            pgtx.Runner[Stores]
	Lifecycle     Lifecycle
	Alerts        Alerts
	Permissions   Permissions
	Environments  Environments
	AutoApprovals AutoApprovals
	Projects      Projects
	Plans         Plans
	Users         Users
	Members       Members
	Limits        Limits
	Imports       Imports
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

// findInOrg scopes the lookup to the actor's organization, so another tenant's policy reads as not found.
func (s *Service) findInOrg(ctx context.Context, actor *auth.Identity, policyID string) (*models.Policy, error) {
	policies, err := s.deps.Policies.Find(ctx, store.Filter{PolicyID: &policyID, OrganizationID: &actor.OrgID})
	if err != nil {
		return nil, err
	}
	if len(policies) == 0 {
		return nil, errutil.NotFound("Secret approval policy with ID '%s' not found", policyID)
	}
	return policies[0], nil
}

func (s *Service) authorize(ctx context.Context, actor *auth.Identity, projectID string, action Action) error {
	checker, err := s.deps.Permissions.Resolve(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return checker.Assert(action)
}

// Delete removes a policy with its requests, grants and alerts, and returns it as it was.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, policyID string) (*models.Policy, error) {
	policy, err := s.findInOrg(ctx, actor, policyID)
	if err != nil {
		return nil, err
	}
	if err := s.authorize(ctx, actor, policy.ProjectID(), ActionDelete); err != nil {
		return nil, err
	}
	var revokedBy *string
	if actor.Actor == auth.ActorTypeUser {
		id := actor.ActorID.String()
		revokedBy = &id
	}
	id := policy.ID().String()
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, _ Stores, tx *pgtx.Tx) error {
		found, err := s.deps.Lifecycle.LockPolicy(ctx, tx, id)
		if err != nil {
			return err
		}
		if !found {
			return errutil.NotFound("Secret approval policy with ID '%s' not found", id)
		}
		if err := s.deps.Lifecycle.DeletePolicy(ctx, tx, id, revokedBy); err != nil {
			return err
		}
		return s.deps.Alerts.DeleteForPolicy(ctx, tx, id)
	})
	if err != nil {
		return nil, err
	}
	return policy, nil
}

// Get scopes the lookup to the actor's organization, so another tenant's policy reads as not found.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, policyID string) (*WithAutoApproval, error) {
	policy, err := s.findInOrg(ctx, actor, policyID)
	if err != nil {
		return nil, err
	}
	if err := s.authorize(ctx, actor, policy.ProjectID(), ActionRead); err != nil {
		return nil, err
	}
	out, err := s.withAutoApproval(ctx, []*models.Policy{policy})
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
