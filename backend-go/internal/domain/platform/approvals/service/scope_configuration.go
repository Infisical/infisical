package service

import (
	"context"
	"encoding/json"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
)

// ScopeConfiguration is the approval setup of one scope, as a product edits it on its own routes.
type ScopeConfiguration struct {
	Steps     []models.PolicyStep
	Bypassers []models.Approver
	// AutoApproval is nil when the scope has no policy or the policy stores no inputs or rules.
	AutoApproval *models.AutoApprovalConfig
}

// SetScopeConfigurationInput replaces a scope's approval setup. Nil Bypassers and AutoApproval keep what is stored.
type SetScopeConfigurationInput struct {
	Name         string
	Conditions   json.RawMessage
	Constraints  json.RawMessage
	Steps        []models.PolicyStep
	Bypassers    *[]models.Approver
	AutoApproval *models.AutoApprovalConfig
}

// GetScopeConfiguration returns the approval setup of the scope's policy, or an empty one when it has none.
func (s *Service) GetScopeConfiguration(ctx context.Context, actor *auth.Identity, policyType string, scope models.PolicyScope, scopeID string) (*ScopeConfiguration, error) {
	policies, _, err := s.ListPolicies(ctx, actor, policyType, scope, scopeID)
	if err != nil {
		return nil, err
	}
	if len(policies) == 0 {
		return &ScopeConfiguration{Steps: []models.PolicyStep{}, Bypassers: []models.Approver{}}, nil
	}
	policy := policies[0]
	configs, err := s.AutoApprovalConfigs(ctx, policy)
	if err != nil {
		return nil, err
	}
	steps := policy.Steps()
	for i := range steps {
		steps[i] = models.PolicyStep{RequiredApprovals: steps[i].RequiredApprovals, Approvers: steps[i].Approvers}
	}
	return &ScopeConfiguration{Steps: steps, Bypassers: policy.Bypassers(), AutoApproval: configs[policy.ID()]}, nil
}

// SetScopeConfiguration creates, updates or deletes the scope's policy so it matches in. A setup with no approvers and
// no auto-approval rules deletes the policy. It returns the policy's id, or nil when the scope is left without one.
func (s *Service) SetScopeConfiguration(ctx context.Context, actor *auth.Identity, policyType string, scope models.PolicyScope, scopeID string, in *SetScopeConfigurationInput) (*string, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, err
	}
	target, err := s.resolveScope(ctx, t, scope, scopeID, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	existingPolicies, err := s.deps.Stores.Policies.ListByScope(ctx, store.PolicyFilter{
		Type: policyType, ProjectID: target.ProjectID, Scope: store.ScopeFilter{Type: target.ScopeType, ID: target.ScopeID},
	})
	if err != nil {
		return nil, err
	}
	var existing *models.Policy
	if len(existingPolicies) > 0 {
		existing = existingPolicies[0]
	}

	hasApprovers := false
	for _, step := range in.Steps {
		hasApprovers = hasApprovers || step.HasApprovers()
	}
	hasRules := in.AutoApproval.HasRules()
	if in.AutoApproval == nil && existing != nil {
		// An omitted config leaves the stored rules in place, so they still count.
		configs, err := s.AutoApprovalConfigs(ctx, existing)
		if err != nil {
			return nil, err
		}
		hasRules = configs[existing.ID()].HasRules()
	}

	if !hasApprovers && !hasRules {
		if existing == nil {
			return nil, nil
		}
		if _, err := s.DeletePolicy(ctx, actor, policyType, existing.ID()); err != nil {
			return nil, err
		}
		id := existing.ID()
		return &id, nil
	}

	// Without approvers the policy keeps no steps, and only its rules can approve a request.
	steps := []models.PolicyStep{}
	if hasApprovers {
		notify := true
		for _, step := range in.Steps {
			step.NotifyApprovers = &notify
			steps = append(steps, step)
		}
	}

	if existing != nil {
		updated, err := s.UpdatePolicy(ctx, actor, policyType, existing.ID(), &UpdatePolicyInput{
			Steps: &steps, Bypassers: in.Bypassers, AutoApproval: in.AutoApproval,
		})
		if err != nil {
			return nil, err
		}
		id := updated.ID()
		return &id, nil
	}

	var bypassers []models.Approver
	if in.Bypassers != nil {
		bypassers = *in.Bypassers
	}
	created, err := s.CreatePolicy(ctx, actor, policyType, &CreatePolicyInput{
		Scope: scope, ScopeID: scopeID, Name: in.Name, Conditions: in.Conditions, Constraints: in.Constraints,
		Steps: steps, Bypassers: bypassers, EnforcementLevel: models.EnforcementHard, AutoApproval: in.AutoApproval,
	})
	if err != nil {
		return nil, err
	}
	id := created.ID()
	return &id, nil
}

// GetRequestableScopes returns which of scopeIDs hold a policy a request can be raised against.
func (s *Service) GetRequestableScopes(ctx context.Context, policyType string, scope models.PolicyScope, scopeIDs []string) ([]store.RequestableScope, error) {
	if len(scopeIDs) == 0 {
		return []store.RequestableScope{}, nil
	}
	return s.deps.Stores.Policies.ListRequestableScopes(ctx, policyType, string(scope), scopeIDs)
}

// GetBypassableScopeIDs returns which of scopeIDs hold a policy that names the user as a bypasser.
func (s *Service) GetBypassableScopeIDs(ctx context.Context, actor *auth.Identity, policyType string, scope models.PolicyScope, scopeIDs []string) ([]string, error) {
	out := []string{}
	if len(scopeIDs) == 0 || actor.Actor != auth.ActorTypeUser {
		return out, nil
	}
	policies, err := s.deps.Stores.Policies.ListInScopes(ctx, policyType, string(scope), scopeIDs)
	if err != nil || len(policies) == 0 {
		return out, err
	}
	identity, err := s.reviewer(ctx, actor, nil)
	if err != nil {
		return nil, err
	}
	for _, policy := range policies {
		if policy.NamesBypasser(identity) && policy.ScopeID() != nil {
			out = append(out, *policy.ScopeID())
		}
	}
	return out, nil
}
