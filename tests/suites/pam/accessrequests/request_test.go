package accessrequests_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamAccessRequest_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record a pending request with the reason and duration when requested by account id", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "2h", "reason": "rotating a leaked key"})

		// Assert
		require.NotNilf(t, res.JSON200, "requesting access returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		got := approvalRequest(t, tn.Admin, res.JSON200.Request.Id).JSON200.Request
		require.Equal(t, statusPending, got.Status)
		require.Equal(t, g.account.ID, got.RequestData.RequestData.AccountId)
		require.Equal(t, g.folder.ID, got.RequestData.RequestData.FolderId)
		require.Equal(t, "2h", got.RequestData.RequestData.Duration)
		require.NotNil(t, got.RequestData.RequestData.Reason)
		require.Equal(t, "rotating a leaked key", *got.RequestData.RequestData.Reason)
		require.Equal(t, g.requester.ID, *got.RequesterId)
	})

	t.Run("should resolve the account when requested by path", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)

		// Action
		res := createRequest(t, g.requester, map[string]any{"path": g.account.Path(), "duration": "30m"})

		// Assert
		require.NotNilf(t, res.JSON200, "requesting access returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		got := approvalRequest(t, tn.Admin, res.JSON200.Request.Id).JSON200.Request
		require.Equal(t, g.account.ID, got.RequestData.RequestData.AccountId)
		require.Equal(t, statusPending, got.Status)
	})

	t.Run("should refuse a duration that is not a single unit and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "2h30m"})

		// Assert
		require.Equalf(t, http.StatusUnprocessableEntity, res.StatusCode(), "requesting access: %s", apierr.Body(res.Body))
		require.Contains(t, string(res.Body), "Invalid access duration. Use a single unit like '30m', '2h', or '1d'")
		require.Zero(t, requestCount(t, tn, g.folder))
	})

	t.Run("should refuse a request naming neither an account nor a path", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)

		// Action
		res := createRequest(t, g.requester, map[string]any{"duration": "1h"})

		// Assert
		require.Equalf(t, http.StatusUnprocessableEntity, res.StatusCode(), "requesting access: %s", apierr.Body(res.Body))
		require.Contains(t, string(res.Body), "Either 'accountId' or 'path' is required")
		require.Zero(t, requestCount(t, tn, g.folder))
	})

	t.Run("should refuse a second pending request for the same account and keep the first", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		first := g.request(t, g.requester, "1h")

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h"})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "You already have a pending request for this account", apierr.Message(res.Body))
		require.Equal(t, 1, requestCount(t, tn, g.folder))
		require.Equal(t, statusPending, g.status(t, first))
	})

	t.Run("should refuse a request for an account whose template does not require approval", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		open := pam.NewAccount(t, tn, g.target, g.folder, pam.NewTemplate(t, tn, g.gw))

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": open.ID, "duration": "1h"})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "This account does not require approval", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})

	t.Run("should forbid a folder member without launch access from requesting it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		auditor := newMember(t, tn, g.folder, "auditor", roleAuditor)

		// Action
		res := createRequest(t, auditor, map[string]any{"accountId": g.account.ID, "duration": "1h"})

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "requesting access: %s", apierr.Body(res.Body))
		require.Equal(t, "You are not a member of this pam-account.", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})

	t.Run("should refuse an account in another organization as not found", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		other := h.NewTenant(t)
		foreign := pam.NewAccount(t, other, fixture.OpenPostgresTarget(t, other), pam.NewFolder(t, other),
			pam.NewTemplate(t, other, pam.NewOfflineGateway(t, other), pam.WithPolicies(map[string]any{"requires-approval": true})))

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": foreign.ID, "duration": "1h"})

		// Assert
		require.Equal(t, http.StatusNotFound, res.StatusCode())
		require.Equal(t, "Account not found", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})
}

func TestPamAccessRequest_CreateThroughGenericRoute(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	genericBody := func(g gated) map[string]any {
		return map[string]any{
			"scope":         "pam-folder",
			"scopeId":       g.folder.ID,
			"justification": "investigating an incident",
			"requestData":   map[string]any{"accountId": g.account.ID, "folderId": g.folder.ID, "duration": "1h"},
		}
	}

	t.Run("should record a pending request the PAM route lists", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)

		// Action
		res, err := g.requester.API.CreatePamAccessApprovalRequestWithBodyWithResponse(t.Context(), "application/json", pam.JSONBody(t, genericBody(g)))

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "requesting access returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, statusPending, g.status(t, res.JSON200.Request.Id))
		require.Equal(t, 1, requestCount(t, tn, g.folder))
	})

	t.Run("should refuse a second pending request after one made through the PAM route", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		g.request(t, g.requester, "1h")

		// Action
		res, err := g.requester.API.CreatePamAccessApprovalRequestWithBodyWithResponse(t.Context(), "application/json", pam.JSONBody(t, genericBody(g)))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "You already have a pending request for this account", apierr.Message(res.Body))
		require.Equal(t, 1, requestCount(t, tn, g.folder))
	})
}

func TestPamAccessRequest_Duration(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a duration over the template's max access duration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withPolicies(map[string]any{"max-access-duration": 3600}))

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "2h"})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Access duration must be at most 1 hour, the maximum set on this account's template", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})

	t.Run("should refuse a duration over the policy's max access duration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		mustCreatePolicy(t, tn.Admin, policyBody(g.folder, "policy-"+id.Short(), "1h", []uuid.UUID{g.approver.ID}))

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "2h"})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Policy constraints not met: Access duration must be at most 1h", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})

	t.Run("should refuse a duration over the folder's seven day bound", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "8d"})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Policy constraints not met: Access duration must be at most 7d", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})

	t.Run("should cap the grant at a template max lowered while the request was pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withPolicies(map[string]any{"max-access-duration": 7200}))
		requestID := g.request(t, g.requester, "2h")
		lowered, err := tn.Admin.API.UpdatePamAccountTemplateWithBodyWithResponse(t.Context(), g.template.ID, "application/json",
			pam.JSONBody(t, map[string]any{"policies": map[string]any{"requires-approval": true, "max-access-duration": 3600}}))
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, lowered.StatusCode(), "lowering the max: %s", apierr.Body(lowered.Body))
		before := time.Now()

		// Action
		mustApprove(t, g.approver, requestID)

		// Assert
		after := time.Now()
		gr := g.grantFor(t, requestID)
		require.NotNil(t, gr.ExpiresAt)
		require.WithinRange(t, *gr.ExpiresAt, before.Add(time.Hour-5*time.Second), after.Add(time.Hour+5*time.Second))
	})

	t.Run("should expire the grant the requested duration after approval", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "30m")
		before := time.Now()

		// Action
		mustApprove(t, g.approver, requestID)

		// Assert
		after := time.Now()
		gr := g.grantFor(t, requestID)
		require.NotNil(t, gr.ExpiresAt)
		require.WithinRange(t, *gr.ExpiresAt, before.Add(30*time.Minute-5*time.Second), after.Add(30*time.Minute+5*time.Second))
	})
}
