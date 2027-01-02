// Package service ports the access approval policy routes onto secret-access policies of the approvals domain.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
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
}

type Permissions interface {
	// Resolve loads the actor's secrets permission in a project, failing when the actor has no access to it.
	Resolve(ctx context.Context, actor *auth.Identity, projectID string) (Checker, error)
}

type Project struct {
	ID    string
	OrgID string
}

type Projects interface {
	// FindBySlug returns the org's project with the slug, or nil.
	FindBySlug(ctx context.Context, orgID uuid.UUID, slug string) (*Project, error)
}

type Environments interface {
	// FindBySlugs returns the project's environments among slugs.
	FindBySlugs(ctx context.Context, projectID string, slugs []string) ([]models.Environment, error)
}

type Plans interface {
	AllowsSecretApproval(ctx context.Context, orgID string) (bool, error)
}

type Users interface {
	// IDsByUsername returns the ids of the users among usernames, keyed by username.
	IDsByUsername(ctx context.Context, usernames []string) (map[string]string, error)
}

type Groups interface {
	// IDsInOrg returns which of the groups belong to the organization.
	IDsInOrg(ctx context.Context, orgID string, groupIDs []string) ([]string, error)
}

type Members interface {
	// EffectiveMembers returns which of the users (directly or through a group) and groups belong to the project.
	EffectiveMembers(ctx context.Context, orgID, projectID string, userIDs, groupIDs []string) (users, groups []string, err error)
}

type Limits interface {
	PoliciesPerEnvironmentCapped(ctx context.Context, orgID string) bool
	AssertPoliciesPerEnvironment(ctx context.Context, orgID string, used int, describe func(max int) string) error
}

// Lifecycle is the approvals domain's side of removing a policy, run in the caller's transaction.
type Lifecycle interface {
	LockPolicy(ctx context.Context, tx *pgtx.Tx, policyID string) (bool, error)
	// DeletePolicy cancels the policy's pending requests, revokes its grants and deletes it, returning the revoked grant ids.
	DeletePolicy(ctx context.Context, tx *pgtx.Tx, policyID string, revokedByUserID *string) ([]string, error)
}

// Privileges removes the temporary access granted through revoked grants; grantId is ON DELETE SET NULL, so
// without this the access would outlive the policy.
type Privileges interface {
	DeleteByGrantIDs(ctx context.Context, tx *pgtx.Tx, grantIDs []string) error
}

// PendingSteps re-snapshots the steps of the policy's pending requests after its reviewers or scope change.
type PendingSteps interface {
	Resnapshot(ctx context.Context, tx *pgtx.Tx, policyID string) error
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

type PolicyCounts interface {
	// CountPoliciesByEnvIDs counts the approval policies of every type placed in each environment.
	CountPoliciesByEnvIDs(ctx context.Context, envIDs []uuid.UUID) (map[uuid.UUID]int, error)
}

// Stores are the stores a policy write uses, bound to one transaction.
type Stores struct {
	Policies  store.Store
	Approvals ApprovalPolicies
	Counts    PolicyCounts
}

type Deps struct {
	Policies     store.Store
	Tx           pgtx.Runner[Stores]
	Lifecycle    Lifecycle
	Privileges   Privileges
	Alerts       Alerts
	PendingSteps PendingSteps
	Permissions  Permissions
	Projects     Projects
	Environments Environments
	Plans        Plans
	Users        Users
	Groups       Groups
	Members      Members
	Limits       Limits
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

func (s *Service) findProject(ctx context.Context, actor *auth.Identity, slug string) (*Project, error) {
	project, err := s.deps.Projects.FindBySlug(ctx, actor.OrgID, slug)
	if err != nil {
		return nil, err
	}
	if project == nil {
		return nil, errutil.NotFound("Project with slug '%s' not found", slug)
	}
	return project, nil
}

func (s *Service) findInOrg(ctx context.Context, actor *auth.Identity, policyID, notFound string) (*models.Policy, error) {
	found, err := s.deps.Policies.Find(ctx, store.Filter{PolicyID: &policyID, OrganizationID: &actor.OrgID})
	if err != nil {
		return nil, err
	}
	if len(found) == 0 {
		return nil, errutil.NotFound("%s", notFound)
	}
	return found[0], nil
}

func (s *Service) authorize(ctx context.Context, actor *auth.Identity, projectID string, action Action) error {
	checker, err := s.deps.Permissions.Resolve(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return checker.Assert(action)
}

// List returns the project's policies to anyone in the project.
func (s *Service) List(ctx context.Context, actor *auth.Identity, projectSlug string) ([]*models.Policy, error) {
	project, err := s.findProject(ctx, actor, projectSlug)
	if err != nil {
		return nil, err
	}
	if _, err := s.deps.Permissions.Resolve(ctx, actor, project.ID); err != nil {
		return nil, err
	}
	return s.deps.Policies.Find(ctx, store.Filter{ProjectID: &project.ID})
}

// Count counts the policies governing an environment for anyone in the project.
func (s *Service) Count(ctx context.Context, actor *auth.Identity, projectSlug, envSlug string) (int, error) {
	project, err := s.findProject(ctx, actor, projectSlug)
	if err != nil {
		return 0, err
	}
	if _, err := s.deps.Permissions.Resolve(ctx, actor, project.ID); err != nil {
		return 0, err
	}
	envs, err := s.deps.Environments.FindBySlugs(ctx, project.ID, []string{envSlug})
	if err != nil {
		return 0, err
	}
	if len(envs) == 0 {
		return 0, errutil.NotFound("Environment with slug '%s' not found", envSlug)
	}
	found, err := s.deps.Policies.Find(ctx, store.Filter{ProjectID: &project.ID, EnvID: &envs[0].ID})
	return len(found), err
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, policyID string) (*models.Policy, error) {
	policy, err := s.findInOrg(ctx, actor, policyID, "Cannot find access approval policy with ID "+policyID)
	if err != nil {
		return nil, err
	}
	if err := s.authorize(ctx, actor, policy.ProjectID(), ActionRead); err != nil {
		return nil, err
	}
	return policy, nil
}

// Delete removes a policy with its requests, grants, the privileges those granted and its alerts.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, policyID string) (*models.Policy, error) {
	policy, err := s.findInOrg(ctx, actor, policyID, "Secret approval policy with ID '"+policyID+"' not found")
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
		grants, err := s.deps.Lifecycle.DeletePolicy(ctx, tx, id, revokedBy)
		if err != nil {
			return err
		}
		if len(grants) > 0 {
			if err := s.deps.Privileges.DeleteByGrantIDs(ctx, tx, grants); err != nil {
				return err
			}
		}
		return s.deps.Alerts.DeleteForPolicy(ctx, tx, id)
	})
	if err != nil {
		return nil, err
	}
	return policy, nil
}
