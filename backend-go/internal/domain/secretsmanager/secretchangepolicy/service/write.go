package service

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const secretsVersionV3 = 3

// ApproverInput is an approver or bypasser as a request names it: a group by id, a user by id or by username.
type ApproverInput struct {
	Type     models.ApproverType
	ID       string
	Username string
}

type CreateInput struct {
	ProjectID                  string
	Name                       string
	Environment                string
	Environments               []string
	SecretPath                 string
	Approvers                  []ApproverInput
	Bypassers                  []ApproverInput
	Approvals                  int
	EnforcementLevel           approvalmodels.EnforcementLevel
	AllowedSelfApprovals       bool
	EnforceOnSecretImports     bool
	BypassForMachineIdentities bool
	DelegatedApproval          bool
	AutoApproval               *approvalmodels.AutoApprovalConfig
}

// UpdateInput leaves a nil field unchanged. Bypassers are replaced even when omitted, as in TS.
type UpdateInput struct {
	Name                       *string
	Approvers                  []ApproverInput
	Bypassers                  []ApproverInput
	Approvals                  int
	SecretPath                 *string
	EnforcementLevel           *approvalmodels.EnforcementLevel
	AllowedSelfApprovals       bool
	EnforceOnSecretImports     *bool
	BypassForMachineIdentities *bool
	Environments               []string
	DelegatedApproval          bool
	AutoApproval               *approvalmodels.AutoApprovalConfig
}

type constraints struct {
	AllowedSelfApprovals   bool `json:"allowedSelfApprovals"`
	EnforceOnSecretImports bool `json:"enforceOnSecretImports"`
}

// reviewers are the approvers and bypassers of a policy with every username resolved to a user id.
type reviewers struct {
	userApprovers  []string
	groupApprovers []string
	userBypassers  []string
	groupBypassers []string
}

func (r reviewers) approvers() []approvalmodels.Approver {
	return toApprovers(r.userApprovers, r.groupApprovers)
}
func (r reviewers) bypassers() []approvalmodels.Approver {
	return toApprovers(r.userBypassers, r.groupBypassers)
}

func toApprovers(users, groups []string) []approvalmodels.Approver {
	out := make([]approvalmodels.Approver, 0, len(users)+len(groups))
	for _, id := range users {
		out = append(out, approvalmodels.UserApprover(id))
	}
	for _, id := range groups {
		out = append(out, approvalmodels.GroupApprover(id))
	}
	return out
}

func split(in []ApproverInput) (userIDs, usernames, groupIDs []string) {
	for _, a := range in {
		switch a.Type {
		case models.ApproverGroup:
			groupIDs = append(groupIDs, a.ID)
		case models.ApproverUser:
			if a.ID != "" {
				userIDs = append(userIDs, a.ID)
			}
			if a.Username != "" {
				usernames = append(usernames, a.Username)
			}
		}
	}
	return userIDs, usernames, groupIDs
}

func (s *Service) resolveUsernames(ctx context.Context, ids, usernames []string, role string) ([]string, error) {
	if len(usernames) == 0 {
		return ids, nil
	}
	found, err := s.deps.Users.IDsByUsername(ctx, usernames)
	if err != nil {
		return nil, err
	}
	var invalid []string
	resolved := slices.Clone(ids)
	for _, name := range usernames {
		if id, ok := found[name]; ok {
			resolved = append(resolved, id)
		} else {
			invalid = append(invalid, name)
		}
	}
	if len(invalid) > 0 {
		return nil, errutil.BadRequest("Invalid %s user: %s", role, strings.Join(invalid, ", "))
	}
	return resolved, nil
}

// resolveReviewers resolves usernames, bypassers first, and checks every reviewer belongs to the project.
func (s *Service) resolveReviewers(ctx context.Context, orgID, projectID string, approvers, bypassers []ApproverInput) (reviewers, error) {
	var r reviewers
	var err error
	bypasserIDs, bypasserNames, groupBypassers := split(bypassers)
	if r.userBypassers, err = s.resolveUsernames(ctx, bypasserIDs, bypasserNames, "bypasser"); err != nil {
		return r, err
	}
	r.groupBypassers = groupBypassers
	approverIDs, approverNames, groupApprovers := split(approvers)
	if r.userApprovers, err = s.resolveUsernames(ctx, approverIDs, approverNames, "approver"); err != nil {
		return r, err
	}
	r.groupApprovers = groupApprovers

	if err := s.verifyMembers(ctx, orgID, projectID, r.userApprovers, r.groupApprovers); err != nil {
		return r, err
	}
	if len(r.userBypassers) > 0 {
		if err := s.verifyMembers(ctx, orgID, projectID, r.userBypassers, nil); err != nil {
			return r, err
		}
	}
	if len(r.groupBypassers) > 0 {
		if err := s.verifyMembers(ctx, orgID, projectID, nil, r.groupBypassers); err != nil {
			return r, err
		}
	}
	return r, nil
}

func (s *Service) verifyMembers(ctx context.Context, orgID, projectID string, userIDs, groupIDs []string) error {
	userIDs, groupIDs = unique(userIDs), unique(groupIDs)
	if len(userIDs) == 0 && len(groupIDs) == 0 {
		return errutil.BadRequest("At least one user or group must be provided for approval policy")
	}
	users, groups, err := s.deps.Members.EffectiveMembers(ctx, orgID, projectID, userIDs, groupIDs)
	if err != nil {
		return err
	}
	if missing := missingFrom(userIDs, users); len(missing) > 0 {
		return errutil.BadRequest("Some users are not members of the project: %s", strings.Join(missing, ", "))
	}
	if missing := missingFrom(groupIDs, groups); len(missing) > 0 {
		return errutil.BadRequest("Some groups are not members of the project: %s", strings.Join(missing, ", "))
	}
	return nil
}

func unique(ids []string) []string {
	var out []string
	for _, id := range ids {
		if !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

func missingFrom(want, have []string) []string {
	var out []string
	for _, id := range want {
		if !slices.Contains(have, id) {
			out = append(out, id)
		}
	}
	return out
}

// findEnvironments loads the project's environments named by slugs, failing (404) when any is missing.
func (s *Service) findEnvironments(ctx context.Context, projectID string, slugs []string) ([]models.Environment, error) {
	envs, err := s.deps.Environments.FindBySlugs(ctx, projectID, slugs)
	if err != nil {
		return nil, err
	}
	if len(envs) == 0 || len(envs) != len(slugs) {
		var missing []string
		for _, slug := range slugs {
			if !slices.ContainsFunc(envs, func(e models.Environment) bool { return e.Slug == slug }) {
				missing = append(missing, slug)
			}
		}
		return nil, errutil.NotFound("One or more environments not found: %s", strings.Join(missing, ", "))
	}
	return envs, nil
}

func assertNoPolicyForPath(ctx context.Context, st store.Store, envs []models.Environment, secretPath string, excludeID *uuid.UUID) error {
	ids := make([]uuid.UUID, len(envs))
	for i, env := range envs {
		ids[i] = env.ID
	}
	existing, err := st.FindForPath(ctx, ids, secretPath, excludeID)
	if err != nil || existing == nil {
		return err
	}
	env := envs[0]
	for _, candidate := range envs {
		if slices.ContainsFunc(existing.Environments(), func(e models.Environment) bool { return e.ID == candidate.ID }) {
			env = candidate
			break
		}
	}
	return errutil.BadRequest("A policy for secret path '%s' already exists in environment '%s'", secretPath, env.Slug)
}

func (s *Service) assertEnvironmentCapacity(ctx context.Context, st store.Store, orgID string, envs []models.Environment, current []models.Environment, describe func(slug string, max int) string) error {
	if !s.deps.Limits.PoliciesPerEnvironmentCapped(ctx, orgID) {
		return nil
	}
	var joining []models.Environment
	for _, env := range envs {
		if !slices.ContainsFunc(current, func(e models.Environment) bool { return e.ID == env.ID }) {
			joining = append(joining, env)
		}
	}
	if len(joining) == 0 {
		return nil
	}
	ids := make([]uuid.UUID, len(joining))
	for i, env := range joining {
		ids[i] = env.ID
	}
	counts, err := st.CountPoliciesByEnvIDs(ctx, ids)
	if err != nil {
		return err
	}
	for _, env := range joining {
		slug := env.Slug
		if err := s.deps.Limits.AssertPoliciesPerEnvironment(ctx, orgID, counts[env.ID], func(max int) string { return describe(slug, max) }); err != nil {
			return err
		}
	}
	return nil
}

func placements(envs []models.Environment, secretPath string) []store.Placement {
	out := make([]store.Placement, len(envs))
	for i, env := range envs {
		out[i] = store.Placement{EnvID: env.ID, SecretPath: secretPath}
	}
	return out
}

func (s *Service) validateAutoApproval(ctx context.Context, orgID, projectID string, config *approvalmodels.AutoApprovalConfig) (*approvalmodels.AutoApprovalConfig, error) {
	if config == nil {
		return nil, nil
	}
	return s.deps.AutoApprovals.Validate(ctx, orgID, projectID, config)
}

func (s *Service) reload(ctx context.Context, st store.Store, id string) (*models.Policy, error) {
	found, err := st.Find(ctx, store.Filter{PolicyID: &id})
	if err != nil {
		return nil, err
	}
	if len(found) == 0 {
		return nil, errutil.NotFound("Secret approval policy with ID '%s' no longer governs any environment", id)
	}
	return found[0], nil
}

func (s *Service) assertPlan(ctx context.Context, orgID, verb string) error {
	allowed, err := s.deps.Plans.AllowsSecretApproval(ctx, orgID)
	if err != nil {
		return err
	}
	if !allowed {
		return errutil.BadRequest("Failed to %s secret approval policy due to plan restriction. Upgrade plan to %s secret approval policy.", verb, verb)
	}
	return nil
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in *CreateInput) (*WithAutoApproval, error) {
	if in.DelegatedApproval {
		if err := approvalmodels.AssertPolicyTypeSupportsDelegation(string(approvalmodels.PolicyTypeSecretChange)); err != nil {
			return nil, err
		}
	}
	_, _, groupApprovers := split(in.Approvers)
	if len(groupApprovers) == 0 && in.Approvals > len(in.Approvers) {
		return nil, errutil.BadRequest("Approvals cannot be greater than approvers")
	}
	if err := s.authorize(ctx, actor, in.ProjectID, ActionCreate); err != nil {
		return nil, err
	}
	version, err := s.deps.Projects.Version(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if version == nil {
		return nil, errutil.NotFound("Project with ID '%s' not found", in.ProjectID)
	}
	if *version != secretsVersionV3 {
		return nil, errutil.BadRequest("Secret approval policies on the global approval system are only supported on projects that have been upgraded to the latest secrets version. Upgrade the project before creating one.")
	}
	orgID := actor.OrgID.String()
	if err := s.assertPlan(ctx, orgID, "create"); err != nil {
		return nil, err
	}

	slugs := in.Environments
	if in.Environment != "" {
		slugs = []string{in.Environment}
	}
	if len(slugs) == 0 {
		return nil, errutil.BadRequest("Must provide either environment or environments")
	}
	envs, err := s.findEnvironments(ctx, in.ProjectID, slugs)
	if err != nil {
		return nil, err
	}
	if err := assertNoPolicyForPath(ctx, s.deps.Policies, envs, in.SecretPath, nil); err != nil {
		return nil, err
	}
	who, err := s.resolveReviewers(ctx, orgID, in.ProjectID, in.Approvers, in.Bypassers)
	if err != nil {
		return nil, err
	}
	autoApproval, err := s.validateAutoApproval(ctx, orgID, in.ProjectID, in.AutoApproval)
	if err != nil {
		return nil, err
	}
	rules, err := json.Marshal(constraints{AllowedSelfApprovals: in.AllowedSelfApprovals, EnforceOnSecretImports: in.EnforceOnSecretImports})
	if err != nil {
		return nil, err
	}
	notify := false
	draft, err := approvalmodels.NewPolicy(&approvalmodels.NewPolicyInput{
		ProjectID: in.ProjectID, OrganizationID: orgID, Type: string(approvalmodels.PolicyTypeSecretChange), Name: in.Name,
		Conditions: json.RawMessage(`[]`), Constraints: rules,
		Steps:     []approvalmodels.PolicyStep{{RequiredApprovals: in.Approvals, NotifyApprovers: &notify, Approvers: who.approvers()}},
		Bypassers: who.bypassers(), BypassForMachineIdentities: in.BypassForMachineIdentities, EnforcementLevel: in.EnforcementLevel,
	}, time.Now())
	if err != nil {
		return nil, err
	}

	var created *models.Policy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := s.assertEnvironmentCapacity(ctx, st.Policies, orgID, envs, nil, func(slug string, max int) string {
			return "Environment '" + slug + "' already has the maximum of " + strconv.Itoa(max) + " approval policies. Delete policies you no longer use before creating another."
		}); err != nil {
			return err
		}
		policy, err := st.Approvals.Create(ctx, draft)
		if err != nil {
			return err
		}
		id, err := uuid.Parse(policy.ID())
		if err != nil {
			return err
		}
		if err := st.Policies.ReplacePlacements(ctx, id, placements(envs, in.SecretPath)); err != nil {
			return err
		}
		if autoApproval != nil {
			if err := st.AutoApprovals.Replace(ctx, policy.ID(), autoApproval); err != nil {
				return err
			}
		}
		created, err = s.reload(ctx, st.Policies, policy.ID())
		return err
	})
	if err != nil {
		return nil, err
	}
	out, err := s.withAutoApproval(ctx, []*models.Policy{created})
	if err != nil {
		return nil, err
	}
	return &out[0], nil
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, policyID string, in *UpdateInput) (*WithAutoApproval, error) {
	if in.DelegatedApproval {
		if err := approvalmodels.AssertPolicyTypeSupportsDelegation(string(approvalmodels.PolicyTypeSecretChange)); err != nil {
			return nil, err
		}
	}
	policy, err := s.findInOrg(ctx, actor, policyID)
	if err != nil {
		return nil, err
	}
	if err := s.authorize(ctx, actor, policy.ProjectID(), ActionEdit); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	if err := s.assertPlan(ctx, orgID, "update"); err != nil {
		return nil, err
	}
	var requested []models.Environment
	if in.Environments != nil {
		slugs := unique(in.Environments)
		if len(slugs) == 0 {
			return nil, errutil.BadRequest("At least one environment must be provided")
		}
		if requested, err = s.findEnvironments(ctx, policy.ProjectID(), slugs); err != nil {
			return nil, err
		}
	}
	who, err := s.resolveReviewers(ctx, orgID, policy.ProjectID(), in.Approvers, in.Bypassers)
	if err != nil {
		return nil, err
	}
	autoApproval, err := s.validateAutoApproval(ctx, orgID, policy.ProjectID(), in.AutoApproval)
	if err != nil {
		return nil, err
	}

	id := policy.ID().String()
	var updated *models.Policy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		locked, err := st.Approvals.FindByIDForUpdate(ctx, id)
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.NotFound("Secret approval policy with ID '%s' not found", id)
		}
		current, err := s.reload(ctx, st.Policies, id)
		if err != nil {
			return err
		}
		if len(who.groupApprovers) == 0 && in.Approvals > len(in.Approvers) {
			return errutil.BadRequest("Approvals cannot be greater than approvers")
		}
		envs := requested
		if envs == nil {
			envs = current.Environments()
		}
		secretPath := current.SecretPath()
		if in.SecretPath != nil {
			secretPath = *in.SecretPath
		}
		currentID := current.ID()
		if err := assertNoPolicyForPath(ctx, st.Policies, envs, secretPath, &currentID); err != nil {
			return err
		}

		enforceOnImports := current.EnforceOnSecretImports()
		if in.EnforceOnSecretImports != nil {
			enforceOnImports = *in.EnforceOnSecretImports
		}
		rules, err := json.Marshal(constraints{AllowedSelfApprovals: in.AllowedSelfApprovals, EnforceOnSecretImports: enforceOnImports})
		if err != nil {
			return err
		}
		steps := locked.Steps()
		first := approvalmodels.PolicyStep{RequiredApprovals: in.Approvals, Approvers: who.approvers()}
		if len(steps) > 0 {
			first.Name, first.NotifyApprovers = steps[0].Name, steps[0].NotifyApprovers
			steps[0] = first
		} else {
			notify := false
			first.NotifyApprovers = &notify
			steps = []approvalmodels.PolicyStep{first}
		}
		bypassers := who.bypassers()
		if err := locked.Edit(&approvalmodels.PolicyEdit{
			Name: in.Name, EnforcementLevel: in.EnforcementLevel, BypassForMachineIdentities: in.BypassForMachineIdentities,
			Constraints: rules, Steps: &steps, Bypassers: &bypassers,
		}); err != nil {
			return err
		}
		if _, err := st.Approvals.Save(ctx, locked); err != nil {
			return err
		}

		if requested != nil || in.SecretPath != nil {
			if err := s.assertEnvironmentCapacity(ctx, st.Policies, orgID, envs, current.Environments(), func(slug string, max int) string {
				return "Environment '" + slug + "' already has the maximum of " + strconv.Itoa(max) + " approval policies. Delete policies you no longer use there before adding this policy to it."
			}); err != nil {
				return err
			}
			if err := st.Policies.ReplacePlacements(ctx, current.ID(), placements(envs, secretPath)); err != nil {
				return err
			}
		}
		if autoApproval != nil {
			if err := st.AutoApprovals.Replace(ctx, id, autoApproval); err != nil {
				return err
			}
		}
		updated, err = s.reload(ctx, st.Policies, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	out, err := s.withAutoApproval(ctx, []*models.Policy{updated})
	if err != nil {
		return nil, err
	}
	return &out[0], nil
}
