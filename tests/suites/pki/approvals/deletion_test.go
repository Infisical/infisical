package approvals_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func (g actionGraph) createDeletionPolicy(t *testing.T, extra map[string]any) *api.CreateCertDeletionApprovalPolicyResponse {
	t.Helper()
	res, err := g.tn.Admin.API.CreateCertDeletionApprovalPolicyWithBodyWithResponse(t.Context(), "application/json", g.policyBody(t, extra))
	require.NoError(t, err)
	return res
}

func (g actionGraph) deletionPolicy(t *testing.T) uuid.UUID {
	t.Helper()
	res := g.createDeletionPolicy(t, nil)
	require.NotNilf(t, res.JSON200, "creating the deletion policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Policy.Id
}

func (g actionGraph) deletionPolicyIDs(t *testing.T) []uuid.UUID {
	t.Helper()
	res, err := g.tn.Admin.API.ListCertDeletionApprovalPoliciesWithResponse(t.Context(), &api.ListCertDeletionApprovalPoliciesParams{
		Scope: api.ListCertDeletionApprovalPoliciesParamsScopePkiApplication,
		Id:    g.App.ID,
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing deletion policies returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	ids := []uuid.UUID{}
	for _, p := range res.JSON200.Policies {
		ids = append(ids, p.Id)
	}
	return ids
}

func (g actionGraph) deleteCertificate(t *testing.T, as *harness.Principal, certID uuid.UUID) *api.DeleteCertificateResponse {
	t.Helper()
	res, err := as.API.DeleteCertificateWithResponse(t.Context(), certID)
	require.NoError(t, err)
	return res
}

// heldDeletion issues a certificate and asks to delete it as the operator, under a
// policy that holds the deletion, and returns the certificate and the approval request.
func (g actionGraph) heldDeletion(t *testing.T) (pki.Certificate, uuid.UUID) {
	t.Helper()
	cert := g.Issue(t, pki.ServerCertificate(id.Short()+".delete.test"))
	res := g.deleteCertificate(t, g.Operator, cert.ID)
	require.NotNilf(t, res.JSON202, "asking to delete returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return cert, res.JSON202.ApprovalRequestId
}

func (g actionGraph) deletionRequestStatus(t *testing.T, requestID uuid.UUID) string {
	t.Helper()
	res, err := g.tn.Admin.API.GetCertDeletionApprovalRequestWithResponse(t.Context(), requestID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the deletion request returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Request.Status
}

func (g actionGraph) deletionRequestIDs(t *testing.T) []uuid.UUID {
	t.Helper()
	res, err := g.tn.Admin.API.ListCertDeletionApprovalRequestsWithResponse(t.Context(), &api.ListCertDeletionApprovalRequestsParams{
		Scope: api.ListCertDeletionApprovalRequestsParamsScopePkiApplication,
		Id:    g.App.ID,
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing deletion requests returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	ids := []uuid.UUID{}
	for _, r := range res.JSON200.Requests {
		ids = append(ids, r.Id)
	}
	return ids
}

func TestCertificateDeletionApprovalPolicy_Manage(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list the application's deletion policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		policyID := g.deletionPolicy(t)

		// Action
		ids := g.deletionPolicyIDs(t)

		// Assert
		require.Equal(t, []uuid.UUID{policyID}, ids)
	})

	t.Run("should store a deletion policy's new name and read it back", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		policyID := g.deletionPolicy(t)

		// Action
		res, err := tn.Admin.API.UpdateCertDeletionApprovalPolicyWithResponse(t.Context(), policyID, api.UpdateCertDeletionApprovalPolicyJSONRequestBody{
			Name: new("renamed-policy"),
		})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "updating the policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		got, err := tn.Admin.API.GetCertDeletionApprovalPolicyWithResponse(t.Context(), policyID)
		require.NoError(t, err)
		require.NotNilf(t, got.JSON200, "reading the policy returned %d: %s", got.StatusCode(), apierr.Body(got.Body))
		require.Equal(t, "renamed-policy", got.JSON200.Policy.Name)
	})

	t.Run("should stop holding the profile's deletions once the policy is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		policyID := g.deletionPolicy(t)
		cert := g.Issue(t, pki.ServerCertificate(id.Short()+".delete.test"))

		// Action
		res, err := tn.Admin.API.DeleteCertDeletionApprovalPolicyWithResponse(t.Context(), policyID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the policy: %s", apierr.Body(res.Body))
		require.Empty(t, g.deletionPolicyIDs(t))
		got, err := tn.Admin.API.GetCertDeletionApprovalPolicyWithResponse(t.Context(), policyID)
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, got.StatusCode())
		require.Equal(t, "Policy not found", apierr.Message(got.Body))
		deleted := g.deleteCertificate(t, tn.Admin, cert.ID)
		require.NotNilf(t, deleted.JSON200, "deleting the certificate returned %d: %s", deleted.StatusCode(), apierr.Body(deleted.Body))
		require.Equal(t, cert.ID, deleted.JSON200.Certificate.Id)
	})

	t.Run("should refuse soft enforcement and create no policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)

		// Action
		res := g.createDeletionPolicy(t, map[string]any{"enforcementLevel": "soft"})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Bypassing approval is not supported for cert-deletion policies", apierr.Message(res.Body))
		require.Empty(t, g.deletionPolicyIDs(t))
	})
}

func TestCertificateDeletionApproval_Request(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should hold a covered deletion as pending and keep the certificate", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.deletionPolicy(t)
		cert := g.Issue(t, pki.ServerCertificate(id.Short()+".delete.test"))

		// Action
		res := g.deleteCertificate(t, g.Operator, cert.ID)

		// Assert
		require.NotNilf(t, res.JSON202, "asking to delete returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, api.DeleteCertificate202JSONResponseBodyStatusPendingApproval, res.JSON202.Status)
		require.Equal(t, "pending", g.deletionRequestStatus(t, res.JSON202.ApprovalRequestId))
		require.Equal(t, []uuid.UUID{res.JSON202.ApprovalRequestId}, g.deletionRequestIDs(t))
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})

	t.Run("should refuse a second deletion while the first waits for approval", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.deletionPolicy(t)
		cert, requestID := g.heldDeletion(t)

		// Action
		res := g.deleteCertificate(t, g.Operator, cert.ID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "A deletion of certificate '"+pki.ReadCertificate(t, tn.Admin, cert.ID).JSON200.Certificate.CommonName+"' is already waiting for approval.", apierr.Message(res.Body))
		require.Equal(t, "pending", g.deletionRequestStatus(t, requestID))
	})

	t.Run("should delete the certificate once the approver approves", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.deletionPolicy(t)
		cert, requestID := g.heldDeletion(t)

		// Action
		res, err := g.approver.API.ApproveCertDeletionApprovalRequestWithResponse(t.Context(), requestID, api.ApproveCertDeletionApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "approving returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "approved", res.JSON200.Request.Status)
		read, err := tn.Admin.API.GetCertificateWithResponse(t.Context(), cert.ID, nil)
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, read.StatusCode())
		require.Truef(t, strings.Contains(apierr.Message(read.Body), "was deleted on"), "reading the certificate: %s", apierr.Body(read.Body))
	})

	t.Run("should refuse the requester approving their own deletion and keep the certificate", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.deletionPolicy(t)
		cert, requestID := g.heldDeletion(t)

		// Action
		res, err := g.Operator.API.ApproveCertDeletionApprovalRequestWithResponse(t.Context(), requestID, api.ApproveCertDeletionApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not an eligible approver for this step", apierr.Message(res.Body))
		require.Equal(t, "pending", g.deletionRequestStatus(t, requestID))
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})

	t.Run("should keep the certificate and accept a new deletion once the approver rejects", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.deletionPolicy(t)
		cert, requestID := g.heldDeletion(t)

		// Action
		res, err := g.approver.API.RejectCertDeletionApprovalRequestWithResponse(t.Context(), requestID, api.RejectCertDeletionApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "rejecting returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "rejected", res.JSON200.Request.Status)
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
		again := g.deleteCertificate(t, g.Operator, cert.ID)
		require.NotNilf(t, again.JSON202, "asking to delete again returned %d: %s", again.StatusCode(), apierr.Body(again.Body))
		require.NotEqual(t, requestID, again.JSON202.ApprovalRequestId)
	})

	t.Run("should end the request and refuse a later approval once the requester cancels", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.deletionPolicy(t)
		cert, requestID := g.heldDeletion(t)

		// Action
		res, err := g.Operator.API.CancelCertDeletionApprovalRequestWithResponse(t.Context(), requestID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "cancelling: %s", apierr.Body(res.Body))
		require.Equal(t, "cancelled", g.deletionRequestStatus(t, requestID))
		late, err := g.approver.API.ApproveCertDeletionApprovalRequestWithResponse(t.Context(), requestID, api.ApproveCertDeletionApprovalRequestJSONRequestBody{})
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, late.StatusCode())
		require.Equal(t, "Request is not pending", apierr.Message(late.Body))
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})

	t.Run("should refuse breaking glass on a deletion and keep it pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newActionGraph(t, tn)
		g.deletionPolicy(t)
		cert, requestID := g.heldDeletion(t)

		// Action
		res, err := g.Operator.API.BreakGlassCertDeletionApprovalRequestWithResponse(t.Context(), requestID, api.BreakGlassCertDeletionApprovalRequestJSONRequestBody{
			BypassReason: "production outage needs this deleted now",
		})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Bypassing approval is not supported for cert-deletion requests", apierr.Message(res.Body))
		require.Equal(t, "pending", g.deletionRequestStatus(t, requestID))
		require.Equal(t, "active", g.certificateStatus(t, cert.ID))
	})
}
