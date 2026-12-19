package approvals_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const keyCompromise = api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE

func (g actionGraph) createRevocationPolicy(t *testing.T, extra map[string]any) *api.CreateCertRevocationApprovalPolicyResponse {
	t.Helper()
	res, err := g.tn.Admin.API.CreateCertRevocationApprovalPolicyWithBodyWithResponse(t.Context(), "application/json", g.policyBody(t, extra))
	require.NoError(t, err)
	return res
}

func (g actionGraph) revocationPolicy(t *testing.T) uuid.UUID {
	t.Helper()
	res := g.createRevocationPolicy(t, nil)
	require.NotNilf(t, res.JSON200, "creating the revocation policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Policy.Id
}

func (g actionGraph) revocationPolicyIDs(t *testing.T) []uuid.UUID {
	t.Helper()
	res, err := g.tn.Admin.API.ListCertRevocationApprovalPoliciesWithResponse(t.Context(), &api.ListCertRevocationApprovalPoliciesParams{
		Scope: api.ListCertRevocationApprovalPoliciesParamsScopePkiApplication,
		Id:    g.App.ID,
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing revocation policies returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	ids := []uuid.UUID{}
	for _, p := range res.JSON200.Policies {
		ids = append(ids, p.Id)
	}
	return ids
}

// heldRevocation issues a certificate and asks to revoke it as the operator, under a
// policy that holds the revocation, and returns the certificate and the approval request.
func (g actionGraph) heldRevocation(t *testing.T) (pki.Certificate, uuid.UUID) {
	t.Helper()
	cert := g.Issue(t, pki.ServerCertificate(id.Short()+".revoke.test"))
	res := pki.RevokeRequest(t, g.Operator, cert.ID, keyCompromise)
	require.NotNilf(t, res.JSON202, "asking to revoke returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return cert, res.JSON202.ApprovalRequestId
}

func (g actionGraph) revocationRequest(t *testing.T, requestID uuid.UUID) *api.GetCertRevocationApprovalRequestResponse {
	t.Helper()
	res, err := g.tn.Admin.API.GetCertRevocationApprovalRequestWithResponse(t.Context(), requestID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the revocation request returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}

func (g actionGraph) revocationRequestIDs(t *testing.T) []uuid.UUID {
	t.Helper()
	res, err := g.tn.Admin.API.ListCertRevocationApprovalRequestsWithResponse(t.Context(), &api.ListCertRevocationApprovalRequestsParams{
		Scope: api.ListCertRevocationApprovalRequestsParamsScopePkiApplication,
		Id:    g.App.ID,
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing revocation requests returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	ids := []uuid.UUID{}
	for _, r := range res.JSON200.Requests {
		ids = append(ids, r.Id)
	}
	return ids
}

func TestCertificateRevocationApprovalPolicy_Manage(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list the application's revocation policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		policyID := g.revocationPolicy(t)

		// Action
		ids := g.revocationPolicyIDs(t)

		// Assert
		require.Equal(t, []uuid.UUID{policyID}, ids)
	})

	t.Run("should store a revocation policy's new name and read it back", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		policyID := g.revocationPolicy(t)

		// Action
		res, err := tn.Admin.API.UpdateCertRevocationApprovalPolicyWithResponse(t.Context(), policyID, api.UpdateCertRevocationApprovalPolicyJSONRequestBody{
			Name: new("renamed-policy"),
		})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "updating the policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		got, err := tn.Admin.API.GetCertRevocationApprovalPolicyWithResponse(t.Context(), policyID)
		require.NoError(t, err)
		require.NotNilf(t, got.JSON200, "reading the policy returned %d: %s", got.StatusCode(), apierr.Body(got.Body))
		require.Equal(t, "renamed-policy", got.JSON200.Policy.Name)
	})

	t.Run("should stop holding the profile's revocations once the policy is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		policyID := g.revocationPolicy(t)
		cert := g.Issue(t, pki.ServerCertificate(id.Short()+".revoke.test"))

		// Action
		res, err := tn.Admin.API.DeleteCertRevocationApprovalPolicyWithResponse(t.Context(), policyID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the policy: %s", apierr.Body(res.Body))
		require.Empty(t, g.revocationPolicyIDs(t))
		got, err := tn.Admin.API.GetCertRevocationApprovalPolicyWithResponse(t.Context(), policyID)
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, got.StatusCode())
		require.Equal(t, "Policy not found", apierr.Message(got.Body))
		refused := pki.RevokeRequest(t, g.Operator, cert.ID, keyCompromise)
		require.Equal(t, http.StatusForbidden, refused.StatusCode())
		require.Equal(t, "Certificate '"+pki.ReadCertificate(t, tn.Admin, cert.ID).JSON200.Certificate.CommonName+"' isn't covered by a revocation approval policy, so you need permission to revoke it directly. Ask an Application Admin to revoke it.", apierr.Message(refused.Body))
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})

	for _, row := range []struct {
		name   string
		extra  map[string]any
		status int
		msg    string
	}{
		{"should refuse soft enforcement and create no policy",
			map[string]any{"enforcementLevel": "soft"}, http.StatusBadRequest,
			"Bypassing approval is not supported for cert-revocation policies"},
		{"should refuse bypassers and create no policy",
			map[string]any{"bypassers": []map[string]any{{"type": "user", "id": uuid.New()}}}, http.StatusBadRequest,
			"Bypassing approval is not supported for cert-revocation policies"},
		{"should refuse a machine identity bypass and create no policy",
			map[string]any{"bypassForMachineIdentities": true}, http.StatusUnprocessableEntity,
			"Revocation approval policies can't be bypassed by machine identities"},
		{"should refuse a policy with no step and create no policy",
			map[string]any{"steps": []any{}}, http.StatusUnprocessableEntity,
			"A revocation approval policy needs at least one approval step"},
	} {
		t.Run(row.name, func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			g := newActionGraph(t, tn)

			// Action
			res := g.createRevocationPolicy(t, row.extra)

			// Assert
			require.Equalf(t, row.status, res.StatusCode(), "creating the policy: %s", apierr.Body(res.Body))
			require.Contains(t, string(res.Body), row.msg)
			require.Empty(t, g.revocationPolicyIDs(t))
		})
	}

	t.Run("should refuse an Auditor as an approver and create no policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.approver = pki.NewMember(t, g.App, "auditor", "auditor")

		// Action
		res := g.createRevocationPolicy(t, nil)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Revocation approvers need an Admin or Operator role in the Application, so they can approve requests. These approvers are Auditors or aren't in the Application: users auditor.", apierr.Message(res.Body))
		require.Empty(t, g.revocationPolicyIDs(t))
	})
}

func TestCertificateRevocationApproval_Request(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should hold a covered revocation as pending and leave the certificate active", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.revocationPolicy(t)
		cert := g.Issue(t, pki.ServerCertificate(id.Short()+".revoke.test"))

		// Action
		res := pki.RevokeRequest(t, g.Operator, cert.ID, keyCompromise)

		// Assert
		require.NotNilf(t, res.JSON202, "asking to revoke returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, api.RevokeCertificate202JSONResponseBodyStatusPendingApproval, res.JSON202.Status)
		require.Equal(t, "pending", g.revocationRequest(t, res.JSON202.ApprovalRequestId).JSON200.Request.Status)
		require.Equal(t, []uuid.UUID{res.JSON202.ApprovalRequestId}, g.revocationRequestIDs(t))
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})

	t.Run("should refuse a second revocation while the first waits for approval", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.revocationPolicy(t)
		cert, requestID := g.heldRevocation(t)

		// Action
		res := pki.RevokeRequest(t, g.Operator, cert.ID, keyCompromise)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "A revocation of certificate '"+pki.ReadCertificate(t, tn.Admin, cert.ID).JSON200.Certificate.CommonName+"' is already waiting for approval.", apierr.Message(res.Body))
		require.Equal(t, "pending", g.revocationRequest(t, requestID).JSON200.Request.Status)
	})

	t.Run("should revoke the certificate once the approver approves", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.revocationPolicy(t)
		cert, requestID := g.heldRevocation(t)

		// Action
		res, err := g.approver.API.ApproveCertRevocationApprovalRequestWithResponse(t.Context(), requestID, api.ApproveCertRevocationApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "approving returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "approved", res.JSON200.Request.Status)
		require.Equal(t, "revoked", g.certificateStatus(t, cert.ID))
	})

	t.Run("should refuse the requester approving their own revocation and leave the certificate active", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.revocationPolicy(t)
		cert, requestID := g.heldRevocation(t)

		// Action
		res, err := g.Operator.API.ApproveCertRevocationApprovalRequestWithResponse(t.Context(), requestID, api.ApproveCertRevocationApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not an eligible approver for this step", apierr.Message(res.Body))
		require.Equal(t, "pending", g.revocationRequest(t, requestID).JSON200.Request.Status)
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})

	t.Run("should leave the certificate active and accept a new revocation once the approver rejects", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.revocationPolicy(t)
		cert, requestID := g.heldRevocation(t)

		// Action
		res, err := g.approver.API.RejectCertRevocationApprovalRequestWithResponse(t.Context(), requestID, api.RejectCertRevocationApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "rejecting returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "rejected", res.JSON200.Request.Status)
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
		again := pki.RevokeRequest(t, g.Operator, cert.ID, keyCompromise)
		require.NotNilf(t, again.JSON202, "asking to revoke again returned %d: %s", again.StatusCode(), apierr.Body(again.Body))
		require.NotEqual(t, requestID, again.JSON202.ApprovalRequestId)
	})

	t.Run("should end the request and refuse a later approval once the requester cancels", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.revocationPolicy(t)
		cert, requestID := g.heldRevocation(t)

		// Action
		res, err := g.Operator.API.CancelCertRevocationApprovalRequestWithResponse(t.Context(), requestID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "cancelling: %s", apierr.Body(res.Body))
		require.Equal(t, "cancelled", g.revocationRequest(t, requestID).JSON200.Request.Status)
		late, err := g.approver.API.ApproveCertRevocationApprovalRequestWithResponse(t.Context(), requestID, api.ApproveCertRevocationApprovalRequestJSONRequestBody{})
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, late.StatusCode())
		require.Equal(t, "Request is not pending", apierr.Message(late.Body))
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})

	t.Run("should show the request as undecidable and not reviewable once its only approver is demoted to Auditor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.revocationPolicy(t)
		cert, requestID := g.heldRevocation(t)
		demoted, err := tn.Admin.API.UpdatePkiApplicationUserMemberRoleWithResponse(t.Context(), g.App.ID, g.approver.ID,
			api.UpdatePkiApplicationUserMemberRoleJSONRequestBody{Role: "auditor"})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, demoted.StatusCode(), "demoting the approver: %s", apierr.Body(demoted.Body))

		// Action
		res, err := g.approver.API.GetCertRevocationApprovalRequestWithResponse(t.Context(), requestID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "reading the request as the demoted approver returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.NotNil(t, res.JSON200.Request.CanReview)
		require.False(t, *res.JSON200.Request.CanReview)
		require.NotNil(t, res.JSON200.Request.ApproversCanNoLongerApprove)
		require.True(t, *res.JSON200.Request.ApproversCanNoLongerApprove)
		require.Equal(t, "pending", res.JSON200.Request.Status)
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})

	t.Run("should refuse breaking glass on a revocation and keep it pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.revocationPolicy(t)
		cert, requestID := g.heldRevocation(t)

		// Action
		res, err := g.Operator.API.BreakGlassCertRevocationApprovalRequestWithResponse(t.Context(), requestID, api.BreakGlassCertRevocationApprovalRequestJSONRequestBody{
			BypassReason: "production outage needs this revoked now",
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Bypassing approval is not supported for cert-revocation requests", apierr.Message(res.Body))
		require.Equal(t, "pending", g.revocationRequest(t, requestID).JSON200.Request.Status)
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})
}
