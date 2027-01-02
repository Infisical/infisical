package service

import (
	"context"
	"encoding/json"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ApproverInput names a user by id or username, or a group by id; Sequence is the step it reviews in.
type ApproverInput struct {
	Type     models.ApproverType
	ID       string
	Username string
	Sequence int
}

type StepApprovals struct {
	StepNumber        int
	NumberOfApprovals int
}

type CreateInput struct {
	ProjectSlug           string
	Name                  string
	SecretPath            string
	Environment           string
	Environments          []string
	Approvers             []ApproverInput
	Bypassers             []ApproverInput
	Approvals             int
	ApprovalsRequired     []StepApprovals
	EnforcementLevel      approvalmodels.EnforcementLevel
	AllowedSelfApprovals  *bool
	MaxTimePeriod         *string
	RequestExpirationTime *string
	RequireJustification  *bool
	DelegatedApproval     *models.DelegatedApproval
}

// UpdateInput leaves a nil field unchanged. A Set flag with a nil value clears the nullable setting.
type UpdateInput struct {
	Name                  *string
	SecretPath            string
	Environments          []string
	Approvers             []ApproverInput
	Bypassers             []ApproverInput
	Approvals             *int
	ApprovalsRequired     []StepApprovals
	EnforcementLevel      *approvalmodels.EnforcementLevel
	AllowedSelfApprovals  *bool
	MaxTimePeriodSet      bool
	MaxTimePeriod         *string
	RequestExpirationSet  bool
	RequestExpirationTime *string
	RequireJustification  *bool
	DelegatedApprovalSet  bool
	DelegatedApproval     *models.DelegatedApproval
}

type reviewers struct {
	steps          []approvalmodels.PolicyStep
	userBypassers  []string
	groupBypassers []string
}

func (r reviewers) bypassers() []approvalmodels.Approver {
	out := make([]approvalmodels.Approver, 0, len(r.userBypassers)+len(r.groupBypassers))
	for _, id := range r.userBypassers {
		out = append(out, approvalmodels.UserApprover(id))
	}
	for _, id := range r.groupBypassers {
		out = append(out, approvalmodels.GroupApprover(id))
	}
	return out
}

func (r reviewers) approvals() int {
	if len(r.steps) == 0 {
		return 1
	}
	return r.steps[0].RequiredApprovals
}

func errDelegatedUnported() error {
	// TODO(port): secret-approvals-sharing — delegated approval systems need the delegated-approval connection checks.
	return errutil.NotImplemented("Delegated approval policies are not supported yet")
}

func (s *Service) assertPlan(ctx context.Context, orgID, verb string) error {
	allowed, err := s.deps.Plans.AllowsSecretApproval(ctx, orgID)
	if err != nil {
		return err
	}
	if !allowed {
		return errutil.BadRequest("Failed to %s access approval policy due to plan restriction. Upgrade plan to %s access approval policy.", verb, verb)
	}
	return nil
}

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

func (s *Service) resolveReviewers(ctx context.Context, orgID, projectID string, approvers, bypassers []ApproverInput, required []StepApprovals, approvals int) (reviewers, error) {
	var r reviewers
	if len(approvers) == 0 {
		return r, errutil.BadRequest("At least one approver should be provided")
	}
	sequenced, err := s.resolveApprovers(ctx, orgID, projectID, approvers)
	if err != nil {
		return r, err
	}
	if r.userBypassers, r.groupBypassers, err = s.resolveBypassers(ctx, orgID, projectID, bypassers); err != nil {
		return r, err
	}
	r.steps = buildSteps(sequenced, required, approvals)
	return r, approvalmodels.AssertStepsCanComplete(r.steps)
}

type sequencedApprover struct {
	approver approvalmodels.Approver
	sequence int
}

func (s *Service) resolveApprovers(ctx context.Context, orgID, projectID string, in []ApproverInput) ([]sequencedApprover, error) {
	var users, groups []sequencedApprover
	var named []ApproverInput
	for _, a := range in {
		switch {
		case a.Type == models.ApproverGroup:
			groups = append(groups, sequencedApprover{approvalmodels.GroupApprover(a.ID), a.Sequence})
		case a.ID != "":
			users = append(users, sequencedApprover{approvalmodels.UserApprover(a.ID), a.Sequence})
		case a.Username != "":
			named = append(named, a)
		}
	}
	if len(named) > 0 {
		names := make([]string, len(named))
		for i, a := range named {
			names[i] = a.Username
		}
		found, err := s.deps.Users.IDsByUsername(ctx, names)
		if err != nil {
			return nil, err
		}
		var invalid []string
		for _, a := range named {
			if _, ok := found[a.Username]; !ok {
				invalid = append(invalid, a.Username)
			}
		}
		if len(invalid) > 0 {
			return nil, errutil.BadRequest("Invalid approver user: %s", strings.Join(invalid, ", "))
		}
		for _, a := range named {
			users = append(users, sequencedApprover{approvalmodels.UserApprover(found[a.Username]), a.Sequence})
		}
	}
	if len(users) > 0 || len(groups) > 0 {
		if err := s.verifyMembers(ctx, orgID, projectID, ids(users), ids(groups)); err != nil {
			return nil, err
		}
	}
	return append(users, groups...), nil
}

func ids(in []sequencedApprover) []string {
	out := make([]string, len(in))
	for i, a := range in {
		out[i] = a.approver.ID
	}
	return out
}

func (s *Service) resolveBypassers(ctx context.Context, orgID, projectID string, in []ApproverInput) (users, groups []string, err error) {
	var names []string
	for _, b := range in {
		switch {
		case b.Type == models.ApproverGroup:
			groups = append(groups, b.ID)
		case b.ID != "":
			users = append(users, b.ID)
		}
		if b.Type == models.ApproverUser && b.Username != "" {
			names = append(names, b.Username)
		}
	}
	groups = unique(groups)
	if len(names) > 0 {
		found, err := s.deps.Users.IDsByUsername(ctx, names)
		if err != nil {
			return nil, nil, err
		}
		var invalid []string
		for _, name := range names {
			if _, ok := found[name]; !ok {
				invalid = append(invalid, name)
			}
		}
		if len(invalid) > 0 {
			return nil, nil, errutil.BadRequest("Invalid bypasser user: %s", strings.Join(invalid, ", "))
		}
		for _, name := range unique(names) {
			users = append(users, found[name])
		}
	}
	users = unique(users)
	if len(groups) > 0 {
		inOrg, err := s.deps.Groups.IDsInOrg(ctx, orgID, groups)
		if err != nil {
			return nil, nil, err
		}
		if missing := missingFrom(groups, inOrg); len(missing) > 0 {
			return nil, nil, errutil.BadRequest("One or more specified bypasser groups are not part of the organization or do not exist. Invalid or non-member group IDs: %s", strings.Join(missing, ", "))
		}
	}
	if len(users) > 0 {
		if err := s.verifyMembers(ctx, orgID, projectID, users, nil); err != nil {
			return nil, nil, err
		}
	}
	return users, groups, nil
}

// buildSteps groups approvers into one step per sequence, in ascending order. A step needs the approvals set
// for its step number, else the first step needs approvals, else one.
func buildSteps(approvers []sequencedApprover, required []StepApprovals, approvals int) []approvalmodels.PolicyStep {
	bySequence := map[int][]approvalmodels.Approver{}
	for _, a := range approvers {
		if !slices.Contains(bySequence[a.sequence], a.approver) {
			bySequence[a.sequence] = append(bySequence[a.sequence], a.approver)
		}
	}
	sequences := make([]int, 0, len(bySequence))
	for seq := range bySequence {
		sequences = append(sequences, seq)
	}
	sort.Ints(sequences)
	notify := false
	steps := make([]approvalmodels.PolicyStep, len(sequences))
	for i, seq := range sequences {
		need := 0
		if idx := slices.IndexFunc(required, func(r StepApprovals) bool { return r.StepNumber == seq }); idx >= 0 {
			need = required[idx].NumberOfApprovals
		}
		if need == 0 && i == 0 {
			need = approvals
		}
		if need == 0 {
			need = 1
		}
		steps[i] = approvalmodels.PolicyStep{RequiredApprovals: need, NotifyApprovers: &notify, Approvers: bySequence[seq]}
	}
	return steps
}

func (s *Service) verifyMembers(ctx context.Context, orgID, projectID string, userIDs, groupIDs []string) error {
	userIDs, groupIDs = unique(userIDs), unique(slices.DeleteFunc(groupIDs, func(id string) bool { return id == "" }))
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

func unique(in []string) []string {
	var out []string
	for _, id := range in {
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

func envIDs(envs []models.Environment) []uuid.UUID {
	out := make([]uuid.UUID, len(envs))
	for i, env := range envs {
		out[i] = env.ID
	}
	return out
}

func assertNoConflict(ctx context.Context, st store.Store, envs []models.Environment, secretPath string, excludeID *uuid.UUID) error {
	if len(envs) == 0 {
		return nil
	}
	conflict, err := st.FindConflict(ctx, envIDs(envs), secretPath, excludeID)
	if err != nil || conflict == nil {
		return err
	}
	for _, env := range envs {
		if env.ID == conflict.EnvID {
			return errutil.BadRequest("A policy for secret path '%s' already exists in environment '%s'", secretPath, env.Slug)
		}
	}
	return errutil.BadRequest("A policy for secret path '%s' already exists", secretPath)
}

func (s *Service) assertEnvironmentCapacity(ctx context.Context, counts PolicyCounts, orgID string, envs, current []models.Environment, describe func(slug string, max int) string) error {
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
	used, err := counts.CountPoliciesByEnvIDs(ctx, envIDs(joining))
	if err != nil {
		return err
	}
	for _, env := range joining {
		slug := env.Slug
		if err := s.deps.Limits.AssertPoliciesPerEnvironment(ctx, orgID, used[env.ID], func(max int) string { return describe(slug, max) }); err != nil {
			return err
		}
	}
	return nil
}

func reload(ctx context.Context, st store.Store, id, notFound string) (*models.Policy, error) {
	found, err := st.Find(ctx, store.Filter{PolicyID: &id})
	if err != nil {
		return nil, err
	}
	if len(found) == 0 {
		return nil, errutil.NotFound("%s", notFound)
	}
	return found[0], nil
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in *CreateInput) (*models.Policy, error) {
	project, err := s.findProject(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	if err := s.authorize(ctx, actor, project.ID, ActionCreate); err != nil {
		return nil, err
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
	envs, err := s.findEnvironments(ctx, project.ID, slugs)
	if err != nil {
		return nil, err
	}
	if in.DelegatedApproval != nil {
		return nil, errDelegatedUnported()
	}
	who, err := s.resolveReviewers(ctx, project.OrgID, project.ID, in.Approvers, in.Bypassers, in.ApprovalsRequired, in.Approvals)
	if err != nil {
		return nil, err
	}
	if err := assertNoConflict(ctx, s.deps.Policies, envs, in.SecretPath, nil); err != nil {
		return nil, err
	}
	rules := models.Constraints{AllowedSelfApprovals: in.AllowedSelfApprovals == nil || *in.AllowedSelfApprovals,
		RequestExpirationTime: in.RequestExpirationTime, MaxTimePeriod: in.MaxTimePeriod,
		RequireJustification: in.RequireJustification != nil && *in.RequireJustification}
	raw, err := json.Marshal(rules)
	if err != nil {
		return nil, err
	}
	draft, err := approvalmodels.NewPolicy(&approvalmodels.NewPolicyInput{
		ProjectID: project.ID, OrganizationID: project.OrgID, Type: string(approvalmodels.PolicyTypeSecretAccess), Name: in.Name,
		Conditions: json.RawMessage(`{}`), Constraints: raw, Steps: who.steps, Bypassers: who.bypassers(),
		EnforcementLevel: in.EnforcementLevel,
	}, time.Now())
	if err != nil {
		return nil, err
	}
	var created *models.Policy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := s.assertEnvironmentCapacity(ctx, st.Counts, orgID, envs, nil, func(slug string, max int) string {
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
		if err := st.Policies.ReplaceEnvironments(ctx, id, envIDs(envs), in.SecretPath); err != nil {
			return err
		}
		created, err = reload(ctx, st.Policies, policy.ID(), "Access approval policy with ID '"+policy.ID()+"' not found")
		return err
	})
	if err != nil {
		return nil, err
	}
	return created, nil
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, policyID string, in *UpdateInput) (*models.Policy, error) {
	notFound := "Access approval policy with ID '" + policyID + "' not found"
	policy, err := s.findInOrg(ctx, actor, policyID, notFound)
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
	envs := policy.Environments()
	if in.Environments != nil {
		found, err := s.deps.Environments.FindBySlugs(ctx, policy.ProjectID(), in.Environments)
		if err != nil {
			return nil, err
		}
		if len(found) != len(in.Environments) {
			var missing []string
			for _, slug := range in.Environments {
				if !slices.ContainsFunc(found, func(e models.Environment) bool { return e.Slug == slug }) {
					missing = append(missing, slug)
				}
			}
			return nil, errutil.NotFound("One or more environments not found: %s", strings.Join(missing, ", "))
		}
		envs = found
	}
	secretPath := in.SecretPath
	if secretPath == "" {
		secretPath = policy.SecretPath()
	}
	slugs := make([]string, len(envs))
	for i, env := range envs {
		slugs[i] = env.Slug
	}
	scopeChanged := secretPath != policy.SecretPath() || in.Environments != nil && !policy.GovernsEnvironments(slugs)
	if policy.DelegatedApproval() != nil || in.DelegatedApprovalSet && in.DelegatedApproval != nil {
		return nil, errDelegatedUnported()
	}

	var updated *models.Policy
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		locked, err := st.Approvals.FindByIDForUpdate(ctx, policy.ID().String())
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.NotFound("%s", notFound)
		}
		current, err := reload(ctx, st.Policies, policy.ID().String(), notFound)
		if err != nil {
			return err
		}
		approvals := current.Approvals()
		if in.Approvals != nil {
			approvals = *in.Approvals
		}
		who, err := s.resolveReviewers(ctx, orgID, current.ProjectID(), in.Approvers, in.Bypassers, in.ApprovalsRequired, approvals)
		if err != nil {
			return err
		}
		rules := current.Constraints()
		rules.AllowedSelfApprovals = in.AllowedSelfApprovals == nil || *in.AllowedSelfApprovals
		if in.RequestExpirationSet {
			rules.RequestExpirationTime = in.RequestExpirationTime
		}
		if in.MaxTimePeriodSet {
			rules.MaxTimePeriod = in.MaxTimePeriod
		}
		if in.RequireJustification != nil {
			rules.RequireJustification = *in.RequireJustification
		}
		raw, err := json.Marshal(rules)
		if err != nil {
			return err
		}
		steps, bypassers := who.steps, who.bypassers()
		if err := locked.Edit(&approvalmodels.PolicyEdit{Name: in.Name, EnforcementLevel: in.EnforcementLevel, Constraints: raw,
			Steps: &steps, Bypassers: &bypassers}); err != nil {
			return err
		}
		if _, err := st.Approvals.Save(ctx, locked); err != nil {
			return err
		}
		if scopeChanged {
			if err := s.assertEnvironmentCapacity(ctx, st.Counts, orgID, envs, current.Environments(), func(slug string, max int) string {
				return "Environment '" + slug + "' already has the maximum of " + strconv.Itoa(max) + " approval policies. Delete policies you no longer use there before adding this policy to it."
			}); err != nil {
				return err
			}
			if err := st.Policies.LockEnvironments(ctx, policy.ID()); err != nil {
				return err
			}
			id := policy.ID()
			if err := assertNoConflict(ctx, st.Policies, envs, secretPath, &id); err != nil {
				return err
			}
			if err := st.Policies.ReplaceEnvironments(ctx, id, envIDs(envs), secretPath); err != nil {
				return err
			}
			if err := s.deps.PendingSteps.Resnapshot(ctx, tx, id.String()); err != nil {
				return err
			}
		}
		updated, err = reload(ctx, st.Policies, policy.ID().String(), notFound)
		return err
	})
	if err != nil {
		return nil, err
	}
	return updated, nil
}
