package service_test

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"sync"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
	secretchangepolicytest "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/testing"
	"github.com/infisical/api/internal/platform/errutil"
)

// linkedApprovals stands in for the approvals policy store; the Postgres store reads the same rows back, so each
// write is mirrored into the secret change policy fake.
type linkedApprovals struct {
	mu       sync.Mutex
	fake     *secretchangepolicytest.FakeStore
	policies map[string]*approvalmodels.Policy
}

func newLinkedApprovals(fake *secretchangepolicytest.FakeStore) *linkedApprovals {
	return &linkedApprovals{fake: fake, policies: map[string]*approvalmodels.Policy{}}
}

func (l *linkedApprovals) snapshot() func() {
	l.mu.Lock()
	saved := maps.Clone(l.policies)
	l.mu.Unlock()
	return func() {
		l.mu.Lock()
		l.policies = saved
		l.mu.Unlock()
	}
}

func (l *linkedApprovals) FindByIDForUpdate(ctx context.Context, id string) (*approvalmodels.Policy, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if p, ok := l.policies[id]; ok {
		return p, nil
	}
	found := findOne(ctx, l.fake, id)
	if found == nil {
		return nil, nil
	}
	rec := found.Record()
	var steps []approvalmodels.PolicyStep
	if rec.RequiredApprovals != nil {
		steps = []approvalmodels.PolicyStep{{RequiredApprovals: *rec.RequiredApprovals}}
	}
	return approvalmodels.RestorePolicy(&approvalmodels.PolicyRecord{ID: id, ProjectID: rec.ProjectID, OrganizationID: rec.OrganizationID.String(), Name: rec.Name,
		Type: string(approvalmodels.PolicyTypeSecretChange), Constraints: unwrap(rec.Constraints), Steps: steps}), nil
}

func (l *linkedApprovals) Create(ctx context.Context, p *approvalmodels.Policy) (*approvalmodels.Policy, error) {
	return l.write(ctx, p, nil)
}

func (l *linkedApprovals) Save(ctx context.Context, p *approvalmodels.Policy) (*approvalmodels.Policy, error) {
	existing := findOne(ctx, l.fake, p.ID())
	var envs []models.GovernedEnvironment
	if existing != nil {
		envs = existing.Record().Environments
	}
	l.fake.Remove(p.ID())
	return l.write(ctx, p, envs)
}

func (l *linkedApprovals) write(ctx context.Context, p *approvalmodels.Policy, envs []models.GovernedEnvironment) (*approvalmodels.Policy, error) {
	l.mu.Lock()
	l.policies[p.ID()] = p
	l.mu.Unlock()
	rec := p.Record()
	bypass := rec.BypassForMachineIdentities
	out := models.PolicyRecord{ID: uuid.MustParse(rec.ID), Name: rec.Name, ProjectID: rec.ProjectID,
		OrganizationID: uuid.MustParse(rec.OrganizationID), EnforcementLevel: string(rec.EnforcementLevel),
		BypassForMachineIdentities: &bypass, Constraints: envelope(rec.Constraints), Environments: envs}
	if len(rec.Steps) > 0 {
		n := rec.Steps[0].RequiredApprovals
		out.RequiredApprovals = &n
		out.Approvers = toApprovers(rec.Steps[0].Approvers)
	}
	out.Bypassers = toApprovers(rec.Bypassers)
	return p, l.fake.Seed(ctx, out)
}

func toApprovers(in []approvalmodels.Approver) []models.Approver {
	out := make([]models.Approver, len(in))
	for i, a := range in {
		t := models.ApproverUser
		if a.IsGroup() {
			t = models.ApproverGroup
		}
		out[i] = models.Approver{Type: t, ID: a.ID}
	}
	return out
}

// world answers the lookups into other domains a policy write makes.
type world struct {
	projectID    string
	version      int
	planAllows   bool
	usernames    map[string]string
	memberUsers  []string
	memberGroups []string
	limit        *int
	limitChecks  []int
}

func newWorld(projectID string) *world {
	return &world{projectID: projectID, version: 3, planAllows: true, usernames: map[string]string{}}
}

func (w *world) Version(_ context.Context, projectID string) (*int, error) {
	if projectID != w.projectID {
		return nil, nil
	}
	return &w.version, nil
}

func (w *world) AllowsSecretApproval(context.Context, string) (bool, error) { return w.planAllows, nil }

func (w *world) IDsByUsername(_ context.Context, names []string) (map[string]string, error) {
	out := map[string]string{}
	for _, n := range names {
		if id, ok := w.usernames[n]; ok {
			out[n] = id
		}
	}
	return out, nil
}

func (w *world) EffectiveMembers(_ context.Context, _, _ string, users, groups []string) ([]string, []string, error) {
	var u, g []string
	for _, id := range users {
		if slices.Contains(w.memberUsers, id) {
			u = append(u, id)
		}
	}
	for _, id := range groups {
		if slices.Contains(w.memberGroups, id) {
			g = append(g, id)
		}
	}
	return u, g, nil
}

func (w *world) PoliciesPerEnvironmentCapped(context.Context, string) bool { return w.limit != nil }

func (w *world) AssertPoliciesPerEnvironment(_ context.Context, _ string, used int, describe func(int) string) error {
	w.limitChecks = append(w.limitChecks, used)
	if used+1 > *w.limit {
		return errutil.BadRequest("%s", describe(*w.limit)).WithName("ResourceLimitExceeded")
	}
	return nil
}

func findOne(ctx context.Context, fake *secretchangepolicytest.FakeStore, id string) *models.Policy {
	found, _ := fake.Find(ctx, store.Filter{PolicyID: &id})
	if len(found) == 0 {
		return nil
	}
	return found[0]
}

// envelope and unwrap mirror the {version, constraints} jsonb envelope the approvals store writes.
func envelope(raw json.RawMessage) json.RawMessage {
	out, _ := json.Marshal(map[string]any{"version": 1, "constraints": raw})
	return out
}

func unwrap(raw json.RawMessage) json.RawMessage {
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(raw, &fields)
	return fields["constraints"]
}
