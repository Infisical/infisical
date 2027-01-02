package service

import (
	"context"
	"encoding/json"
	"sort"
	"strings"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectAdminRole = "admin"

// CreatePolicyInput is a new policy as the API receives it.
type CreatePolicyInput struct {
	Scope                      models.PolicyScope
	ScopeID                    string
	Name                       string
	MaxRequestTTL              *string
	Conditions                 json.RawMessage
	Constraints                json.RawMessage
	Steps                      []models.PolicyStep
	BypassForMachineIdentities bool
	EnforcementLevel           models.EnforcementLevel
	Bypassers                  []models.Approver
	// AutoApproval is nil when the caller sent none.
	AutoApproval *models.AutoApprovalConfig
}

// UpdatePolicyInput changes the fields that are set.
type UpdatePolicyInput struct {
	Name                       *string
	MaxRequestTTL              *string
	ClearMaxRequestTTL         bool
	Conditions                 json.RawMessage
	Constraints                json.RawMessage
	Steps                      *[]models.PolicyStep
	BypassForMachineIdentities *bool
	EnforcementLevel           *models.EnforcementLevel
	Bypassers                  *[]models.Approver
	// AutoApproval replaces the stored inputs and rules when set.
	AutoApproval *models.AutoApprovalConfig
}

func (s *Service) resolveScope(ctx context.Context, t *Type, scope models.PolicyScope, scopeID, orgID string) (ScopeTarget, error) {
	if scope == models.PolicyScopeProject {
		return ScopeTarget{OrgID: orgID, ProjectID: scopeID}, nil
	}
	scopeType := string(scope)
	registered := t.scope(&scopeType)
	if registered == nil {
		return ScopeTarget{}, t.refuseScope(scopeType)
	}
	projectID, err := registered.ResolveProjectID(ctx, scopeID)
	if err != nil {
		return ScopeTarget{}, err
	}
	return ScopeTarget{OrgID: orgID, ProjectID: projectID, ScopeType: &scopeType, ScopeID: &scopeID}, nil
}

func (s *Service) assertCanManagePolicy(ctx context.Context, t *Type, target ScopeTarget, actor *auth.Identity, action models.PolicyManagementAction) error {
	if scope := t.scope(target.ScopeType); scope != nil && target.ScopeID != nil {
		return scope.AssertCanManagePolicies(ctx, actor, target.ProjectID, *target.ScopeID, action)
	}
	if !t.ProjectWide {
		return t.refuseScope(string(models.PolicyScopeProject))
	}
	isAdmin, err := s.deps.ProjectRoles.HasProjectRole(ctx, actor, target.ProjectID, projectAdminRole)
	if err != nil {
		return err
	}
	if !isAdmin {
		return errutil.Forbidden("User has insufficient privileges")
	}
	return nil
}

func assertBypassSupported(t *Type, enforcement *models.EnforcementLevel, bypassers []models.Approver) error {
	usesBypass := (enforcement != nil && *enforcement == models.EnforcementSoft) || len(bypassers) > 0
	if usesBypass && !t.SupportsBreakGlass {
		return errutil.BadRequest("Bypassing approval is not supported for %s policies", t.Name)
	}
	return nil
}

// validateAutoApproval returns the auto-approval config to store, or nil when the caller sent none.
// ValidateAutoApproval checks an auto-approval config against the policy type and the members of the policy's project.
func (s *Service) ValidateAutoApproval(ctx context.Context, policyType, orgID, projectID string, in *models.AutoApprovalConfig) (*models.AutoApprovalConfig, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, err
	}
	return s.validateAutoApproval(ctx, t, orgID, projectID, in)
}

func (s *Service) validateAutoApproval(ctx context.Context, t *Type, orgID, projectID string, in *models.AutoApprovalConfig) (*models.AutoApprovalConfig, error) {
	config, err := models.NewAutoApprovalConfig(t.Name, t.AutoApproval, in)
	if err != nil || config == nil {
		return config, err
	}
	users, groups := config.RequesterCheckMembers()
	if len(users) > 0 {
		members, err := s.deps.ProjectMembers.ListProjectUserIDs(ctx, orgID, projectID)
		if err != nil {
			return nil, err
		}
		if id, rule, missing := firstMissing(users, members); missing {
			return nil, errutil.BadRequest("Rule '%s' checks for user '%s', who isn't a member of the policy's project", rule, id)
		}
	}
	if len(groups) > 0 {
		members, err := s.deps.ProjectMembers.ListProjectGroupIDs(ctx, orgID, projectID)
		if err != nil {
			return nil, err
		}
		if id, rule, missing := firstMissing(groups, members); missing {
			return nil, errutil.BadRequest("Rule '%s' checks for group '%s', which isn't a member of the policy's project", rule, id)
		}
	}
	return config, nil
}

func firstMissing(ruleByID map[string]string, members []string) (id, rule string, missing bool) {
	present := make(map[string]bool, len(members))
	for _, m := range members {
		present[m] = true
	}
	ids := make([]string, 0, len(ruleByID))
	for id := range ruleByID {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if !present[id] {
			return id, ruleByID[id], true
		}
	}
	return "", "", false
}

// AutoApprovalConfigs returns the stored auto-approval config of each policy that has one.
func (s *Service) AutoApprovalConfigs(ctx context.Context, policies ...*models.Policy) (map[string]*models.AutoApprovalConfig, error) {
	ids := make([]string, len(policies))
	for i, policy := range policies {
		ids[i] = policy.ID()
	}
	return s.deps.Stores.AutoApproval.FindByPolicyIDs(ctx, ids)
}

// assertNoAutoApprovalRules refuses a request on a policy with auto-approval inputs or rules: the rule engine
// that evaluates them is not ported, and creating the request without it would skip them silently.
func (s *Service) assertNoAutoApprovalRules(ctx context.Context, policy *models.Policy) error {
	configs, err := s.AutoApprovalConfigs(ctx, policy)
	if err != nil {
		return err
	}
	if !configs[policy.ID()].IsEmpty() {
		return errutil.NotImplemented("Requests on approval policies with auto-approval rules are not available yet")
	}
	return nil
}

func matchPolicy(ctx context.Context, t *Type, projectID string, inputs json.RawMessage) (*models.Policy, error) {
	if t.MatchPolicy == nil {
		return nil, errutil.NotImplemented("Policy matching is not available for %s yet", t.Name)
	}
	return t.MatchPolicy(ctx, projectID, inputs)
}

func (s *Service) MatchPolicy(ctx context.Context, policyType, projectID string, inputs json.RawMessage) (*models.Policy, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, err
	}
	return matchPolicy(ctx, t, projectID, inputs)
}

type PolicyMatch struct {
	RequiresApproval  bool
	HasActiveGrant    bool
	MaxAccessDuration json.RawMessage
}

func (s *Service) CheckPolicyMatch(ctx context.Context, actor *auth.Identity, policyType, projectID string, inputs json.RawMessage) (PolicyMatch, error) {
	if s.deps.ProjectAccess == nil {
		return PolicyMatch{}, errutil.NotImplemented("Approval project permissions are not available yet")
	}
	if err := s.deps.ProjectAccess.AssertProjectAccess(ctx, actor, projectID); err != nil {
		return PolicyMatch{}, err
	}
	t, err := s.types.get(policyType)
	if err != nil {
		return PolicyMatch{}, err
	}
	policy, err := matchPolicy(ctx, t, projectID, inputs)
	if err != nil || policy == nil {
		return PolicyMatch{}, err
	}
	active, err := s.hasActiveGrant(ctx, actor, t, projectID, inputs)
	if err != nil {
		return PolicyMatch{}, err
	}
	if err := s.assertNoAutoApprovalRules(ctx, policy); err != nil {
		return PolicyMatch{}, err
	}
	var constraints struct {
		AccessDuration struct{ Max json.RawMessage }
		Constraints    struct {
			AccessDuration struct{ Max json.RawMessage }
		}
	}
	if err := json.Unmarshal(policy.Constraints(), &constraints); err != nil && len(policy.Constraints()) > 0 {
		return PolicyMatch{}, errutil.DatabaseErr("Invalid stored approval policy constraints").WithErrf("%w", err)
	}
	maxDuration := constraints.AccessDuration.Max
	if len(maxDuration) == 0 {
		maxDuration = constraints.Constraints.AccessDuration.Max
	}
	return PolicyMatch{RequiresApproval: !active, HasActiveGrant: active, MaxAccessDuration: maxDuration}, nil
}

func ids(approvers []models.Approver) string {
	out := make([]string, len(approvers))
	for i, approver := range approvers {
		out[i] = approver.ID
	}
	return strings.Join(out, ", ")
}

// assertCanBeNamed refuses approvers and bypassers who could never act on a request: users outside the
// project for a project-wide policy, and anyone the product says lacks the access reviewing needs.
func (s *Service) assertCanBeNamed(ctx context.Context, t *Type, target ScopeTarget, approvers, bypassers []models.Approver) error {
	if target.ScopeID == nil {
		if err := s.assertProjectMembers(ctx, target, append(append([]models.Approver{}, approvers...), bypassers...)); err != nil {
			return err
		}
	}
	if t.FilterActiveApprovers == nil {
		return nil
	}
	for _, group := range []struct {
		as    string
		named []models.Approver
	}{{"approver", approvers}, {"bypasser", bypassers}} {
		if len(group.named) == 0 {
			continue
		}
		active, err := t.FilterActiveApprovers(ctx, target, group.named)
		if err != nil {
			return err
		}
		isActive := map[models.Approver]bool{}
		for _, approver := range active {
			isActive[approver] = true
		}
		var ineligible []models.Approver
		for _, approver := range group.named {
			if !isActive[approver] {
				ineligible = append(ineligible, approver)
			}
		}
		if len(ineligible) == 0 {
			continue
		}
		if t.DescribeIneligible != nil {
			message, err := t.DescribeIneligible(ctx, target, ineligible, group.as)
			if err != nil {
				return err
			}
			if message != "" {
				return errutil.BadRequest("%s", message)
			}
		}
		return errutil.BadRequest("These %ss don't have the access this policy needs: %s", group.as, ids(ineligible))
	}
	return nil
}

func (s *Service) assertProjectMembers(ctx context.Context, target ScopeTarget, named []models.Approver) error {
	var userIDs []string
	seen := map[string]bool{}
	for _, approver := range named {
		if !approver.IsGroup() && !seen[approver.ID] {
			seen[approver.ID] = true
			userIDs = append(userIDs, approver.ID)
		}
	}
	if len(userIDs) == 0 {
		return nil
	}
	members, err := s.deps.ProjectMembers.ListProjectUserIDs(ctx, target.OrgID, target.ProjectID)
	if err != nil {
		return err
	}
	isMember := map[string]bool{}
	for _, id := range members {
		isMember[id] = true
	}
	var notInProject []string
	for _, id := range userIDs {
		if !isMember[id] {
			notInProject = append(notInProject, id)
		}
	}
	if len(notInProject) > 0 {
		return errutil.BadRequest("Some users are not members of the project: %s", strings.Join(notInProject, ", "))
	}
	return nil
}

func allApprovers(steps []models.PolicyStep) []models.Approver {
	var out []models.Approver
	for _, step := range steps {
		out = append(out, step.Approvers...)
	}
	return out
}

// CreatePolicy adds a policy to a scope.
func (s *Service) CreatePolicy(ctx context.Context, actor *auth.Identity, policyType string, in *CreatePolicyInput) (*models.Policy, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, err
	}
	target, err := s.resolveScope(ctx, t, in.Scope, in.ScopeID, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if t.RequiredScope != nil && (target.ScopeType == nil || *target.ScopeType != string(*t.RequiredScope)) {
		return nil, errutil.BadRequest("%s policies must use the %s scope", policyType, *t.RequiredScope)
	}
	if err := s.assertCanManagePolicy(ctx, t, target, actor, models.PolicyActionCreate); err != nil {
		return nil, err
	}
	if t.AssertPlanAllows != nil {
		if err := t.AssertPlanAllows(ctx, actor, target.ProjectID); err != nil {
			return nil, err
		}
	}
	if err := assertBypassSupported(t, &in.EnforcementLevel, in.Bypassers); err != nil {
		return nil, err
	}
	if t.OnePerScope && target.ScopeID != nil {
		existing, err := s.deps.Stores.Policies.FindOneInScope(ctx, policyType, target.ScopeType, target.ScopeID)
		if err != nil {
			return nil, err
		}
		if existing != nil {
			return nil, errutil.BadRequest("An approval policy named '%s' already governs this scope. Update it instead of creating another.", existing.Name())
		}
	}
	if t.AssertWithinLimit != nil {
		if err := t.AssertWithinLimit(ctx, actor); err != nil {
			return nil, err
		}
	}
	if t.ValidatePolicyInput != nil {
		if err := t.ValidatePolicyInput(in.Conditions, in.Constraints); err != nil {
			return nil, err
		}
	}
	policy, err := models.NewPolicy(&models.NewPolicyInput{
		ProjectID: target.ProjectID, OrganizationID: actor.OrgID.String(), Type: policyType, Name: in.Name,
		MaxRequestTTL: in.MaxRequestTTL, Conditions: in.Conditions, Constraints: in.Constraints,
		Steps: in.Steps, Bypassers: in.Bypassers, BypassForMachineIdentities: in.BypassForMachineIdentities,
		EnforcementLevel: in.EnforcementLevel, ScopeType: target.ScopeType, ScopeID: target.ScopeID,
	}, s.deps.Now())
	if err != nil {
		return nil, err
	}
	if err := s.assertCanBeNamed(ctx, t, target, allApprovers(in.Steps), in.Bypassers); err != nil {
		return nil, err
	}
	autoApproval, err := s.validateAutoApproval(ctx, t, target.OrgID, target.ProjectID, in.AutoApproval)
	if err != nil {
		return nil, err
	}
	var created *models.Policy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		var err error
		if created, err = st.Policies.Create(ctx, policy); err != nil || autoApproval == nil {
			return err
		}
		return st.AutoApproval.Replace(ctx, created.ID(), autoApproval)
	})
	if err != nil {
		return nil, err
	}
	return created, nil
}

// ListPolicies returns a scope's policies of one type and the project they belong to.
func (s *Service) ListPolicies(ctx context.Context, actor *auth.Identity, policyType string, scope models.PolicyScope, scopeID string) ([]*models.Policy, string, error) {
	t, err := s.types.get(policyType)
	if err != nil {
		return nil, "", err
	}
	target, err := s.resolveScope(ctx, t, scope, scopeID, actor.OrgID.String())
	if err != nil {
		return nil, "", err
	}
	if err := s.assertCanManagePolicy(ctx, t, target, actor, models.PolicyActionRead); err != nil {
		return nil, "", err
	}
	policies, err := s.deps.Stores.Policies.ListByScope(ctx, store.PolicyFilter{
		Type: policyType, ProjectID: target.ProjectID, Scope: store.ScopeFilter{Type: target.ScopeType, ID: target.ScopeID},
	})
	if err != nil {
		return nil, "", err
	}
	return policies, target.ProjectID, nil
}

// loadForManagement finds a policy and checks the actor may do action to it. The permission check runs
// before the type comparison, so a caller without access never learns the policy's type.
func (s *Service) loadForManagement(ctx context.Context, actor *auth.Identity, policyID, policyType string, action models.PolicyManagementAction) (*models.Policy, *Type, error) {
	policy, err := s.deps.Stores.Policies.FindByID(ctx, policyID)
	if err != nil {
		return nil, nil, err
	}
	if policy == nil {
		return nil, nil, errutil.NotFound("Policy not found")
	}
	t, err := s.types.get(policy.Type())
	if err != nil {
		return nil, nil, err
	}
	target := ScopeTarget{OrgID: policy.OrganizationID(), ProjectID: policy.ProjectID(), ScopeType: policy.ScopeType(), ScopeID: policy.ScopeID()}
	if err := s.assertCanManagePolicy(ctx, t, target, actor, action); err != nil {
		return nil, nil, err
	}
	if !policy.IsOfType(policyType) {
		return nil, nil, errutil.BadRequest("Policy type mismatch: expected %s, got %s", policyType, policy.Type())
	}
	return policy, t, nil
}

// GetPolicy returns one policy.
func (s *Service) GetPolicy(ctx context.Context, actor *auth.Identity, policyType, policyID string) (*models.Policy, error) {
	policy, _, err := s.loadForManagement(ctx, actor, policyID, policyType, models.PolicyActionRead)
	if err != nil {
		return nil, err
	}
	return policy, nil
}

// UpdatePolicy changes a policy.
func (s *Service) UpdatePolicy(ctx context.Context, actor *auth.Identity, policyType, policyID string, in *UpdatePolicyInput) (*models.Policy, error) {
	policy, t, err := s.loadForManagement(ctx, actor, policyID, policyType, models.PolicyActionEdit)
	if err != nil {
		return nil, err
	}
	var bypassers []models.Approver
	if in.Bypassers != nil {
		bypassers = *in.Bypassers
	}
	if err := assertBypassSupported(t, in.EnforcementLevel, bypassers); err != nil {
		return nil, err
	}
	var approvers []models.Approver
	if in.Steps != nil {
		if err := models.AssertStepsCanComplete(*in.Steps); err != nil {
			return nil, err
		}
		approvers = allApprovers(*in.Steps)
	}
	target := ScopeTarget{OrgID: policy.OrganizationID(), ProjectID: policy.ProjectID(), ScopeType: policy.ScopeType(), ScopeID: policy.ScopeID()}
	if err := s.assertCanBeNamed(ctx, t, target, approvers, bypassers); err != nil {
		return nil, err
	}
	autoApproval, err := s.validateAutoApproval(ctx, t, policy.OrganizationID(), policy.ProjectID(), in.AutoApproval)
	if err != nil {
		return nil, err
	}
	if t.ValidatePolicyInput != nil && (in.Conditions != nil || in.Constraints != nil) {
		if err := t.ValidatePolicyInput(in.Conditions, in.Constraints); err != nil {
			return nil, err
		}
	}

	var updated *models.Policy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		locked, err := st.Policies.FindByIDForUpdate(ctx, policyID)
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.NotFound("Policy not found")
		}
		constraints := in.Constraints
		if constraints != nil && t.MergeConstraints != nil {
			if constraints, err = t.MergeConstraints(locked.Constraints(), constraints); err != nil {
				return err
			}
		}
		if err := locked.Edit(&models.PolicyEdit{
			Name: in.Name, MaxRequestTTL: in.MaxRequestTTL, ClearMaxRequestTTL: in.ClearMaxRequestTTL,
			Conditions: in.Conditions, Constraints: constraints, BypassForMachineIdentities: in.BypassForMachineIdentities,
			EnforcementLevel: in.EnforcementLevel, Steps: in.Steps, Bypassers: in.Bypassers,
		}); err != nil {
			return err
		}
		if updated, err = st.Policies.Save(ctx, locked); err != nil || autoApproval == nil {
			return err
		}
		return st.AutoApproval.Replace(ctx, updated.ID(), autoApproval)
	})
	if err != nil {
		return nil, err
	}
	return updated, nil
}

// DeletePolicy removes a policy and cancels the requests still waiting on it. It returns the policy's project.
func (s *Service) DeletePolicy(ctx context.Context, actor *auth.Identity, policyType, policyID string) (string, error) {
	policy, t, err := s.loadForManagement(ctx, actor, policyID, policyType, models.PolicyActionDelete)
	if err != nil {
		return "", err
	}
	var canceled []*models.Request
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, tx *pgtx.Tx) error {
		var err error
		if canceled, err = st.Requests.ClosePendingByPolicy(ctx, policyID, models.ClosureCancelled); err != nil {
			return err
		}
		if err := st.Policies.DeleteByID(ctx, policyID); err != nil {
			return err
		}
		return s.emitClosed(ctx, tx, RequestCancelled, canceled)
	})
	if err != nil {
		return "", err
	}
	if t.OnRejected != nil {
		for _, request := range canceled {
			if err := t.OnRejected(ctx, request); err != nil {
				return "", err
			}
		}
	}
	return policy.ProjectID(), nil
}
