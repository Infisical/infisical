package approvals_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// gatedSigner is a signer whose operator needs the approver's approval to sign once.
type gatedSigner struct {
	tn       *harness.Tenant
	proj     *pki.Project
	signer   pki.Signer
	operator *harness.Principal
	approver *harness.Principal
}

func newGatedSigner(t *testing.T, tn *harness.Tenant) gatedSigner {
	t.Helper()
	proj := pki.CertManager(t, tn)
	operator := tn.NewUser(t, harness.WithName("operator"))
	approver := tn.NewUser(t, harness.WithName("approver"))
	proj.Grant(t, operator)
	proj.Grant(t, approver)
	s := pki.NewSigner(t, proj, pki.SignerMember(operator, "operator"), pki.SignerMember(approver, "admin"))
	pki.RequireApproval(t, s, approver.ID, 1)
	return gatedSigner{tn: tn, proj: proj, signer: s, operator: operator, approver: approver}
}

// request asks to sign once as the operator and returns the approval request.
func (g gatedSigner) request(t *testing.T) uuid.UUID {
	t.Helper()
	return g.requestWith(t, api.RequestToSignJSONRequestBody{Justification: "release 1.2.0", RequestedSignings: new(1)})
}

func (g gatedSigner) requestWith(t *testing.T, body api.RequestToSignJSONRequestBody) uuid.UUID {
	t.Helper()
	res, err := g.operator.API.RequestToSignWithResponse(t.Context(), g.signer.ID, body)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "requesting to sign: %s", apierr.Body(res.Body))
	var out struct {
		ID uuid.UUID `json:"id"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &out))
	return out.ID
}

func (g gatedSigner) status(t *testing.T, requestID uuid.UUID) string {
	t.Helper()
	res, err := g.tn.Admin.API.GetCertCodeSigningApprovalRequestWithResponse(t.Context(), requestID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the signing request returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Request.Status
}

func (g gatedSigner) requireCannotSign(t *testing.T) {
	t.Helper()
	signed, _ := pki.Sign(t, g.operator, g.signer.ID)
	pki.RequireApprovalRequired(t, g.tn, g.signer.ID, signed)
}

func TestCodeSigningApproval_Generic(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should reject a signing request and keep the requester from signing once the approver rejects", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		requestID := g.request(t)

		// Action
		res, err := g.approver.API.RejectCertCodeSigningApprovalRequestWithResponse(t.Context(), requestID, api.RejectCertCodeSigningApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "rejecting returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "rejected", res.JSON200.Request.Status)
		require.Equal(t, "rejected", g.status(t, requestID))
		g.requireCannotSign(t)
	})

	t.Run("should refuse the requester rejecting their own signing request and keep it pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		requestID := g.request(t)

		// Action
		res, err := g.operator.API.RejectCertCodeSigningApprovalRequestWithResponse(t.Context(), requestID, api.RejectCertCodeSigningApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not an eligible approver for this step", apierr.Message(res.Body))
		require.Equal(t, "pending", g.status(t, requestID))
	})

	t.Run("should end the signing request and refuse a later approval once the requester cancels", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		requestID := g.request(t)

		// Action
		res, err := g.operator.API.CancelCertCodeSigningApprovalRequestWithResponse(t.Context(), requestID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "cancelling: %s", apierr.Body(res.Body))
		require.Equal(t, "cancelled", g.status(t, requestID))
		late, err := g.approver.API.ApproveCertCodeSigningApprovalRequestWithResponse(t.Context(), requestID, api.ApproveCertCodeSigningApprovalRequestJSONRequestBody{})
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, late.StatusCode())
		require.Equal(t, "Request is not pending", apierr.Message(late.Body))
		g.requireCannotSign(t)
	})

	t.Run("should refuse the approver cancelling a signing request they did not make and keep it pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		requestID := g.request(t)

		// Action
		res, err := g.approver.API.CancelCertCodeSigningApprovalRequestWithResponse(t.Context(), requestID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not the requester of this request", apierr.Message(res.Body))
		require.Equal(t, "pending", g.status(t, requestID))
	})

	t.Run("should return the pending request again when the same signing is requested twice", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "Only a request that declares a scope is matched against the requester's pending ones.")

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		var body api.RequestToSignJSONRequestBody
		require.NoError(t, json.Unmarshal([]byte(`{"justification": "release 1.2.0", "requestedSignings": 1, "scope": {"command": "make release"}}`), &body))
		first := g.requestWith(t, body)

		// Action
		second := g.requestWith(t, body)

		// Assert
		require.Equal(t, first, second)
		list, err := tn.Admin.API.ListSignerRequestsWithResponse(t.Context(), g.signer.ID, &api.ListSignerRequestsParams{Statuses: new("pending")})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, list.StatusCode(), "listing requests: %s", apierr.Body(list.Body))
		var pending struct {
			Requests []struct {
				ID uuid.UUID `json:"id"`
			} `json:"requests"`
		}
		require.NoError(t, json.Unmarshal(list.Body, &pending))
		require.Len(t, pending.Requests, 1)
		require.Equal(t, first, pending.Requests[0].ID)
	})

	t.Run("should refuse breaking glass on a signing request and keep it pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		requestID := g.request(t)

		// Action
		res, err := g.operator.API.BreakGlassCertCodeSigningApprovalRequestWithResponse(t.Context(), requestID, api.BreakGlassCertCodeSigningApprovalRequestJSONRequestBody{
			BypassReason: "production outage needs a signed build now",
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Bypassing approval is not supported for cert-code-signing requests", apierr.Message(res.Body))
		require.Equal(t, "pending", g.status(t, requestID))
		g.requireCannotSign(t)
	})
}

// newProjectSigningPolicy creates a code signing policy on the project through the
// generic route, approved by approver, and returns its id.
func newProjectSigningPolicy(t *testing.T, tn *harness.Tenant, proj *pki.Project, approver uuid.UUID) uuid.UUID {
	t.Helper()
	var body api.CreateCertCodeSigningApprovalPolicyJSONRequestBody
	raw, err := json.Marshal(map[string]any{
		"name":        "signing-" + id.Short(),
		"scope":       "project",
		"scopeId":     proj.ID,
		"constraints": map[string]any{"maxSignings": 3},
		"steps":       []map[string]any{{"requiredApprovals": 1, "approvers": []map[string]any{{"type": "user", "id": approver}}}},
	})
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(raw, &body))
	res, err := tn.Admin.API.CreateCertCodeSigningApprovalPolicyWithResponse(t.Context(), body)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating the code signing policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Policy.Id
}

func projectSigningPolicyIDs(t *testing.T, tn *harness.Tenant, proj *pki.Project) []uuid.UUID {
	t.Helper()
	res, err := tn.Admin.API.ListCertCodeSigningApprovalPoliciesWithResponse(t.Context(), &api.ListCertCodeSigningApprovalPoliciesParams{
		Scope: api.ListCertCodeSigningApprovalPoliciesParamsScopeProject,
		Id:    proj.ID,
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing code signing policies returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	ids := []uuid.UUID{}
	for _, p := range res.JSON200.Policies {
		ids = append(ids, p.Id)
	}
	return ids
}

func signingPolicyName(t *testing.T, tn *harness.Tenant, policyID uuid.UUID) string {
	t.Helper()
	res, err := tn.Admin.API.GetCertCodeSigningApprovalPolicyWithResponse(t.Context(), policyID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the code signing policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Policy.Name
}

func TestCodeSigningApprovalPolicy_Generic(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list a code signing policy created on the project with its constraints", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		approver := tn.NewUser(t, harness.WithName("approver"))
		proj.Grant(t, approver)
		policyID := newProjectSigningPolicy(t, tn, proj, approver.ID)

		// Action
		res, err := tn.Admin.API.ListCertCodeSigningApprovalPoliciesWithResponse(t.Context(), &api.ListCertCodeSigningApprovalPoliciesParams{
			Scope: api.ListCertCodeSigningApprovalPoliciesParamsScopeProject,
			Id:    proj.ID,
		})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.Policies, 1)
		require.Equal(t, policyID, res.JSON200.Policies[0].Id)
		require.Equal(t, 3, *res.JSON200.Policies[0].Constraints.Constraints.MaxSignings)
	})

	t.Run("should store a code signing policy's new name and read it back", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		approver := tn.NewUser(t, harness.WithName("approver"))
		proj.Grant(t, approver)
		policyID := newProjectSigningPolicy(t, tn, proj, approver.ID)

		// Action
		res, err := tn.Admin.API.UpdateCertCodeSigningApprovalPolicyWithResponse(t.Context(), policyID, api.UpdateCertCodeSigningApprovalPolicyJSONRequestBody{
			Name: new("renamed-policy"),
		})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "updating returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "renamed-policy", signingPolicyName(t, tn, policyID))
	})

	t.Run("should refuse a project member renaming a code signing policy and keep its name", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		approver := tn.NewUser(t, harness.WithName("approver"))
		proj.Grant(t, approver)
		policyID := newProjectSigningPolicy(t, tn, proj, approver.ID)
		before := signingPolicyName(t, tn, policyID)

		// Action
		res, err := approver.API.UpdateCertCodeSigningApprovalPolicyWithResponse(t.Context(), policyID, api.UpdateCertCodeSigningApprovalPolicyJSONRequestBody{
			Name: new("renamed-policy"),
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "User has insufficient privileges", apierr.Message(res.Body))
		require.Equal(t, before, signingPolicyName(t, tn, policyID))
	})

	t.Run("should remove a code signing policy from the project once it is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		approver := tn.NewUser(t, harness.WithName("approver"))
		proj.Grant(t, approver)
		policyID := newProjectSigningPolicy(t, tn, proj, approver.ID)

		// Action
		res, err := tn.Admin.API.DeleteCertCodeSigningApprovalPolicyWithResponse(t.Context(), policyID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting: %s", apierr.Body(res.Body))
		require.Empty(t, projectSigningPolicyIDs(t, tn, proj))
		got, err := tn.Admin.API.GetCertCodeSigningApprovalPolicyWithResponse(t.Context(), policyID)
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, got.StatusCode())
		require.Equal(t, "Policy not found", apierr.Message(got.Body))
	})

	t.Run("should refuse a signer operator opening a request through the generic route and record none", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		policyID := newProjectSigningPolicy(t, tn, g.proj, g.approver.ID)
		body := api.CreateCertCodeSigningApprovalRequestJSONRequestBody{Scope: "project", ScopeId: g.proj.ID}
		body.RequestData.ApprovalPolicyId = policyID
		body.RequestData.SignerId = g.signer.ID
		body.RequestData.SignerName = "signer"
		body.RequestData.RequestedSignings = new(1)

		// Action
		res, err := g.operator.API.CreateCertCodeSigningApprovalRequestWithResponse(t.Context(), body)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not allowed to sign on code-signers", apierr.Message(res.Body))
		list, err := tn.Admin.API.ListCertCodeSigningApprovalRequestsWithResponse(t.Context(), &api.ListCertCodeSigningApprovalRequestsParams{
			Scope: api.ListCertCodeSigningApprovalRequestsParamsScopeProject,
			Id:    g.proj.ID,
		})
		require.NoError(t, err)
		require.NotNilf(t, list.JSON200, "listing requests returned %d: %s", list.StatusCode(), apierr.Body(list.Body))
		require.Empty(t, list.JSON200.Requests)
		g.requireCannotSign(t)
	})
}

// policyID is the id of the approval policy the signer gates signing with.
func (g gatedSigner) policyID(t *testing.T) uuid.UUID {
	t.Helper()
	res, err := g.tn.Admin.API.GetSignerApprovalPolicyWithResponse(t.Context(), g.signer.ID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the signer's policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Id
}

func TestCodeSigningSignerPolicy_Generic(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should read a signer's policy through the generic route with its constraints", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		policyID := g.policyID(t)

		// Action
		res, err := tn.Admin.API.GetCertCodeSigningApprovalPolicyWithResponse(t.Context(), policyID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "reading returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, policyID, res.JSON200.Policy.Id)
		require.Equal(t, 1, *res.JSON200.Policy.Constraints.Constraints.MaxSignings)
	})

	t.Run("should store a new name for a signer's policy through the generic route", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		policyID := g.policyID(t)

		// Action
		res, err := tn.Admin.API.UpdateCertCodeSigningApprovalPolicyWithResponse(t.Context(), policyID, api.UpdateCertCodeSigningApprovalPolicyJSONRequestBody{
			Name: new("renamed-policy"),
		})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "updating returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "renamed-policy", signingPolicyName(t, tn, policyID))
	})

	t.Run("should refuse deleting a signer's policy through the generic route and keep gating signing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGatedSigner(t, tn)
		policyID := g.policyID(t)

		// Action
		res, err := tn.Admin.API.DeleteCertCodeSigningApprovalPolicyWithResponse(t.Context(), policyID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "This approval policy belongs to a code signing signer and is removed with it. Delete the signer instead, or change its approvals from the signer.", apierr.Message(res.Body))
		require.Equal(t, policyID, g.policyID(t))
		g.requireCannotSign(t)
	})
}
