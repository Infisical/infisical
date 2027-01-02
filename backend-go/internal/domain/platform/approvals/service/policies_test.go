package service_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	approvalstest "github.com/infisical/api/internal/domain/platform/approvals/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const fakeType = "cert-request"

type fakeProject struct {
	admins  map[string]bool
	members []string
}

func (p *fakeProject) HasProjectRole(_ context.Context, actor *auth.Identity, _, _ string) (bool, error) {
	return p.admins[actor.ActorID.String()], nil
}

func (p *fakeProject) ListProjectUserIDs(context.Context, string, string) ([]string, error) {
	return p.members, nil
}

func (p *fakeProject) AssertProjectAccess(context.Context, *auth.Identity, string) error {
	return nil
}

func (p *fakeProject) CanProject(_ context.Context, actor *auth.Identity, _, _, _ string) (bool, error) {
	return p.admins[actor.ActorID.String()], nil
}

func (p *fakeProject) AssertOrgMember(_ context.Context, actor *auth.Identity, orgID string) error {
	if actor.OrgID.String() != orgID {
		return errutil.Forbidden("User has insufficient privileges")
	}
	return nil
}

type fakeAutoApproval map[string]bool

func (f fakeAutoApproval) PoliciesWithConfig(_ context.Context, policyIDs []string) (map[string]bool, error) {
	out := map[string]bool{}
	for _, id := range policyIDs {
		if f[id] {
			out[id] = true
		}
	}
	return out, nil
}

type harness struct {
	svc       *service.Service
	stores    store.Stores
	tx        pgtx.Runner[store.Stores]
	project   *fakeProject
	auto      fakeAutoApproval
	admin     *auth.Identity
	outsider  *auth.Identity
	projectID string
	approver  string
	rejected  []string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	fake := approvalstest.NewFake()
	h := &harness{
		stores:    fake.Stores(),
		admin:     &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
		outsider:  &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
		projectID: uuid.NewString(),
		approver:  uuid.NewString(),
		auto:      fakeAutoApproval{},
	}
	h.project = &fakeProject{admins: map[string]bool{h.admin.ActorID.String(): true}, members: []string{h.approver}}
	h.tx = pgtx.NewInMemoryRunner(h.stores, fake.Snapshot)
	h.svc = service.New(t.Context(), slog.Default(), &service.Deps{
		Tx:     h.tx,
		Stores: h.stores, ProjectRoles: h.project, ProjectMembers: h.project, AutoApproval: h.auto,
		ProjectAccess: h.project, OrgAccess: h.project,
	})
	h.svc.RegisterType(&service.Type{
		Name: fakeType, ProjectWide: true,
		OnRejected: func(_ context.Context, request *models.Request) error {
			h.rejected = append(h.rejected, request.ID())
			return nil
		},
	})
	return h
}

func (h *harness) input() *service.CreatePolicyInput {
	return &service.CreatePolicyInput{
		Scope: models.PolicyScopeProject, ScopeID: h.projectID, Name: "policy",
		Conditions: json.RawMessage(`{}`), Constraints: json.RawMessage(`{}`), EnforcementLevel: models.EnforcementHard,
		Steps: []models.PolicyStep{{RequiredApprovals: 1, Approvers: []models.Approver{models.UserApprover(h.approver)}}},
	}
}

func (h *harness) policyCount(t *testing.T) int {
	t.Helper()
	policies, err := h.stores.Policies.ListByScope(t.Context(), store.PolicyFilter{Type: fakeType, ProjectID: h.projectID, Scope: store.AnyScope()})
	require.NoError(t, err)
	return len(policies)
}

func requireError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, message, apiErr.Message)
}

func TestCreatePolicy(t *testing.T) {
	t.Run("a project admin creates a project-wide policy", func(t *testing.T) {
		h := newHarness(t)
		policy, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, h.input())
		require.NoError(t, err)
		require.Equal(t, h.projectID, policy.ProjectID())
		require.Equal(t, h.admin.OrgID.String(), policy.OrganizationID())
		require.Nil(t, policy.ScopeType())
		require.Equal(t, 1, h.policyCount(t))
	})

	t.Run("a non-admin is refused and nothing is stored", func(t *testing.T) {
		h := newHarness(t)
		_, err := h.svc.CreatePolicy(t.Context(), h.outsider, fakeType, h.input())
		requireError(t, err, 403, "User has insufficient privileges")
		require.Zero(t, h.policyCount(t))
	})

	t.Run("an approver outside the project is refused", func(t *testing.T) {
		h := newHarness(t)
		in := h.input()
		stranger := uuid.NewString()
		in.Steps[0].Approvers = []models.Approver{models.UserApprover(stranger)}
		_, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, in)
		requireError(t, err, 400, "Some users are not members of the project: "+stranger)
		require.Zero(t, h.policyCount(t))
	})

	t.Run("a step that can never complete is refused", func(t *testing.T) {
		h := newHarness(t)
		in := h.input()
		in.Steps[0].RequiredApprovals = 2
		_, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, in)
		requireError(t, err, 400, "Step 1 requires 2 approvals but only has 1 approver. Add approvers to the step or lower its required approvals.")
		require.Zero(t, h.policyCount(t))
	})

	t.Run("bypass settings are refused for a type without break-glass", func(t *testing.T) {
		h := newHarness(t)
		in := h.input()
		in.EnforcementLevel = models.EnforcementSoft
		_, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, in)
		requireError(t, err, 400, "Bypassing approval is not supported for cert-request policies")
		require.Zero(t, h.policyCount(t))
	})

	t.Run("a scope the type does not use is refused", func(t *testing.T) {
		h := newHarness(t)
		in := h.input()
		in.Scope = models.PolicyScopePamFolder
		_, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, in)
		requireError(t, err, 400, "Unsupported scope: pam-folder")
	})

	t.Run("an unregistered type and auto-approval rules answer 501", func(t *testing.T) {
		h := newHarness(t)
		_, err := h.svc.CreatePolicy(t.Context(), h.admin, "pam-access", h.input())
		requireError(t, err, 501, "Approval policies of type pam-access are not available yet")
		in := h.input()
		in.ConfiguresAutoApproval = true
		_, err = h.svc.CreatePolicy(t.Context(), h.admin, fakeType, in)
		requireError(t, err, 501, "Auto-approval rules are not available yet")
		require.Zero(t, h.policyCount(t))
	})
}

func TestScopedPolicies(t *testing.T) {
	h := newHarness(t)
	folder := models.PolicyScopePamFolder
	var asked []models.PolicyManagementAction
	h.svc.RegisterType(&service.Type{
		Name: "pam-access", OnePerScope: true, RequiredScope: &folder, SupportsBreakGlass: true,
		Scopes: []service.Scope{{
			Type:             folder,
			ResolveProjectID: func(context.Context, string) (string, error) { return h.projectID, nil },
			AssertCanManagePolicies: func(_ context.Context, _ *auth.Identity, _, _ string, action models.PolicyManagementAction) error {
				asked = append(asked, action)
				return nil
			},
		}},
	})
	in := h.input()
	in.Scope, in.ScopeID = folder, uuid.NewString()
	in.EnforcementLevel = models.EnforcementSoft

	policy, err := h.svc.CreatePolicy(t.Context(), h.outsider, "pam-access", in)
	require.NoError(t, err)
	require.Equal(t, "pam-folder", *policy.ScopeType())
	require.Equal(t, []models.PolicyManagementAction{models.PolicyActionCreate}, asked)

	_, err = h.svc.CreatePolicy(t.Context(), h.outsider, "pam-access", in)
	requireError(t, err, 400, "An approval policy named 'policy' already governs this scope. Update it instead of creating another.")

	projectWide := h.input()
	_, err = h.svc.CreatePolicy(t.Context(), h.admin, "pam-access", projectWide)
	requireError(t, err, 400, "pam-access policies must use the pam-folder scope")
}

func TestGetAndListPolicies(t *testing.T) {
	h := newHarness(t)
	created, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, h.input())
	require.NoError(t, err)

	policies, projectID, err := h.svc.ListPolicies(t.Context(), h.admin, fakeType, models.PolicyScopeProject, h.projectID)
	require.NoError(t, err)
	require.Len(t, policies, 1)
	require.Equal(t, h.projectID, projectID)

	_, err = h.svc.GetPolicy(t.Context(), h.outsider, fakeType, created.ID())
	requireError(t, err, 403, "User has insufficient privileges")
	_, err = h.svc.GetPolicy(t.Context(), h.admin, fakeType, uuid.NewString())
	requireError(t, err, 404, "Policy not found")

	h.svc.RegisterType(&service.Type{Name: "cert-deletion", ProjectWide: true})
	_, err = h.svc.GetPolicy(t.Context(), h.admin, "cert-deletion", created.ID())
	requireError(t, err, 400, "Policy type mismatch: expected cert-deletion, got cert-request")

	h.auto[created.ID()] = true
	_, err = h.svc.GetPolicy(t.Context(), h.admin, fakeType, created.ID())
	requireError(t, err, 501, "Approval policies with auto-approval rules are not available yet")
}

func TestUpdatePolicy(t *testing.T) {
	h := newHarness(t)
	created, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, h.input())
	require.NoError(t, err)

	name := "renamed"
	updated, err := h.svc.UpdatePolicy(t.Context(), h.admin, fakeType, created.ID(), &service.UpdatePolicyInput{Name: &name})
	require.NoError(t, err)
	require.Equal(t, "renamed", updated.Name())
	require.Len(t, updated.Steps(), 1)

	impossible := []models.PolicyStep{{RequiredApprovals: 3, Approvers: []models.Approver{models.UserApprover(h.approver)}}}
	other := "other"
	_, err = h.svc.UpdatePolicy(t.Context(), h.admin, fakeType, created.ID(), &service.UpdatePolicyInput{Name: &other, Steps: &impossible})
	requireError(t, err, 400, "Step 1 requires 3 approvals but only has 1 approver. Add approvers to the step or lower its required approvals.")
	_, err = h.svc.UpdatePolicy(t.Context(), h.outsider, fakeType, created.ID(), &service.UpdatePolicyInput{Name: &other})
	requireError(t, err, 403, "User has insufficient privileges")

	stored, err := h.stores.Policies.FindByID(t.Context(), created.ID())
	require.NoError(t, err)
	require.Equal(t, "renamed", stored.Name())
	require.Equal(t, 1, stored.Steps()[0].RequiredApprovals)
}

func TestDeletePolicy(t *testing.T) {
	h := newHarness(t)
	created, err := h.svc.CreatePolicy(t.Context(), h.admin, fakeType, h.input())
	require.NoError(t, err)
	pending, err := h.stores.Requests.Create(t.Context(), models.OpenRequest(&models.OpenRequestInput{
		ProjectID: h.projectID, OrganizationID: h.admin.OrgID.String(),
		Policy:    models.RequestPolicy{ID: created.ID(), Type: fakeType, Steps: created.Steps()},
		Requester: models.UserRequester(uuid.NewString(), "R", "r@example.com"), Payload: json.RawMessage(`{}`),
	}, created.UpdatedAt()))
	require.NoError(t, err)

	_, err = h.svc.DeletePolicy(t.Context(), h.outsider, fakeType, created.ID())
	requireError(t, err, 403, "User has insufficient privileges")
	require.Equal(t, 1, h.policyCount(t))
	untouched, err := h.stores.Requests.FindByID(t.Context(), pending.ID())
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusPending, untouched.Status())

	projectID, err := h.svc.DeletePolicy(t.Context(), h.admin, fakeType, created.ID())
	require.NoError(t, err)
	require.Equal(t, h.projectID, projectID)
	require.Zero(t, h.policyCount(t))
	canceled, err := h.stores.Requests.FindByID(t.Context(), pending.ID())
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusCancelled, canceled.Status())
	require.Equal(t, []string{pending.ID()}, h.rejected)
}
