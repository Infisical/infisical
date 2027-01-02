package service_test

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	approvalstest "github.com/infisical/api/internal/domain/platform/approvals/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	callbackToken = service.DelegatedCallbackTokenPrefix + "token-issued-at-dispatch"
	externalID    = "9d41f2a7c3b24e1088f6a05e7b1d4c93"
)

var callbackNow = time.Date(2026, 10, 21, 12, 0, 0, 0, time.UTC)

// reversingCipher stands in for the project's data key: reversible and not the identity.
type reversingCipher struct{}

func reverse(in []byte) []byte {
	out := make([]byte, len(in))
	for i, b := range in {
		out[len(in)-1-i] = b
	}
	return out
}

func (reversingCipher) Encrypt(p []byte) ([]byte, error) { return reverse(p), nil }
func (reversingCipher) Decrypt(c []byte) ([]byte, error) { return reverse(c), nil }

type projectCiphers struct{}

func (projectCiphers) ProjectCipher(context.Context, string) (service.Cipher, error) {
	return reversingCipher{}, nil
}

type recordingOutbox struct{ events []service.OutboxEvent }

func (o *recordingOutbox) EmitIn(_ context.Context, _ *pgtx.Tx, events []service.OutboxEvent) error {
	o.events = append(o.events, events...)
	return nil
}

type delegatedHarness struct {
	svc       *service.Service
	fake      *approvalstest.Fake
	stores    store.Stores
	outbox    *recordingOutbox
	request   *models.Request
	delegated *models.DelegatedRequest
	policy    *models.Policy
	orgID     string
	canceled  []string
}

// newDelegatedHarness seeds a pending secret access request whose delegated row ServiceNow received as
// externalID, holding callbackToken.
func newDelegatedHarness(t *testing.T) *delegatedHarness {
	t.Helper()
	ctx := t.Context()
	fake := approvalstest.NewFake()
	h := &delegatedHarness{fake: fake, stores: fake.Stores(), outbox: &recordingOutbox{}, orgID: uuid.NewString()}
	h.svc = service.New(ctx, slog.Default(), &service.Deps{
		Tx: pgtx.NewInMemoryRunner(h.stores, fake.Snapshot), Stores: h.stores,
		ProjectCiphers: projectCiphers{}, Outbox: h.outbox,
		Now: func() time.Time { return callbackNow },
	})
	h.svc.RegisterType(&service.Type{
		Name: string(models.PolicyTypeSecretAccess), ProjectWide: true,
		EmitRequestEvent: func(_ context.Context, _ *pgtx.Tx, event service.RequestEvent, request *models.Request) error {
			if event == service.RequestCancelled {
				h.canceled = append(h.canceled, request.ID())
			}
			return nil
		},
	})

	projectID := uuid.NewString()
	policy, err := models.NewPolicy(&models.NewPolicyInput{
		ProjectID: projectID, OrganizationID: h.orgID, Type: string(models.PolicyTypeSecretAccess), Name: "delegated",
		Conditions: json.RawMessage(`{}`), Constraints: json.RawMessage(`{}`),
		Steps: []models.PolicyStep{{RequiredApprovals: 1, Approvers: []models.Approver{models.UserApprover(uuid.NewString())}}},
	}, callbackNow)
	require.NoError(t, err)
	h.policy, err = h.stores.Policies.Create(ctx, policy)
	require.NoError(t, err)
	_, err = h.stores.DelegatedPolicies.Create(ctx, models.NewDelegatedPolicy(policy.ID(), models.DelegatedPolicyTypeServiceNow, uuid.NewString(), callbackNow))
	require.NoError(t, err)

	expiresAt := callbackNow.Add(time.Hour)
	h.request, err = h.stores.Requests.Create(ctx, models.OpenRequest(&models.OpenRequestInput{
		ProjectID: projectID, OrganizationID: h.orgID,
		Policy:    models.RequestPolicy{ID: policy.ID(), Type: policy.Type(), Steps: policy.Steps()},
		Requester: models.UserRequester(uuid.NewString(), "Requester", "requester@example.com"),
		Payload:   json.RawMessage(`{}`), ExpiresAt: &expiresAt,
	}, callbackNow))
	require.NoError(t, err)

	created, err := h.stores.DelegatedRequests.Create(ctx, models.NewDelegatedRequest(h.request.ID(), models.DelegatedPolicyTypeServiceNow, callbackNow))
	require.NoError(t, err)
	encrypted, _ := reversingCipher{}.Encrypt([]byte(callbackToken))
	issued, err := h.stores.DelegatedRequests.IssueCallbackToken(ctx, created.ID(), encrypted)
	require.NoError(t, err)
	require.True(t, issued)
	h.delegated, err = h.stores.DelegatedRequests.Apply(ctx, created.ID(), models.TransitionDeliver(externalID, nil))
	require.NoError(t, err)
	return h
}

func (h *delegatedHarness) callback(token *string, external string) service.DelegatedCallback {
	return service.DelegatedCallback{Token: token, Event: models.DelegatedCallbackSecretsAccessRequest, ExternalID: external}
}

func (h *delegatedHarness) current(t *testing.T) (models.DelegatedRequestRecord, models.RequestRecord) {
	t.Helper()
	delegated, err := h.stores.DelegatedRequests.FindByID(t.Context(), h.delegated.ID())
	require.NoError(t, err)
	request, err := h.stores.Requests.FindByID(t.Context(), h.request.ID())
	require.NoError(t, err)
	return delegated.Record(), request.Record()
}

func requireCallbackRejected(t *testing.T, err error) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, 403, apiErr.Status)
	require.Equal(t, "PermissionDeniedError", apiErr.Name)
	require.Equal(t, "Callback rejected.", apiErr.Message)
}

func strp(s string) *string { return &s }

func TestDelegatedApprovalOptions_ListsServiceNow(t *testing.T) {
	h := newDelegatedHarness(t)
	require.Equal(t, []service.DelegatedOption{{Name: "ServiceNow", Type: models.DelegatedPolicyTypeServiceNow, Connection: "servicenow"}},
		h.svc.DelegatedApprovalOptions())
}

func TestHandleDelegatedCallback_RefusesEveryBadCallbackTheSameWayAndChangesNothing(t *testing.T) {
	cases := map[string]service.DelegatedCallback{
		"unknown external id": {Token: strp(callbackToken), ExternalID: "unknown"},
		"missing token":       {ExternalID: externalID},
		"malformed token":     {Token: strp("not-prefixed"), ExternalID: externalID},
		"token mismatch":      {Token: strp(service.DelegatedCallbackTokenPrefix + "guess"), ExternalID: externalID},
	}
	for name, in := range cases {
		t.Run(name, func(t *testing.T) {
			h := newDelegatedHarness(t)
			beforeDelegated, beforeRequest := h.current(t)
			in.Event = models.DelegatedCallbackSecretsAccessRequest
			requireCallbackRejected(t, h.svc.HandleDelegatedCallback(t.Context(), in))
			afterDelegated, afterRequest := h.current(t)
			require.Equal(t, beforeDelegated, afterDelegated)
			require.Equal(t, beforeRequest, afterRequest)
			require.Empty(t, h.outbox.events)
		})
	}
}

func TestHandleDelegatedCallback_EmitsAReadBackKeyedOnTheRequestAndAttempt(t *testing.T) {
	h := newDelegatedHarness(t)
	require.NoError(t, h.svc.HandleDelegatedCallback(t.Context(), h.callback(strp(callbackToken), externalID)))

	require.Len(t, h.outbox.events, 1)
	event := h.outbox.events[0]
	namespace := uuid.MustParse("6583d64a-24ad-474f-8de8-48cbd24dd1f3")
	require.Equal(t, uuid.NewSHA1(namespace, []byte(h.delegated.ID()+":1")), event.ID)
	require.Equal(t, string(models.DelegatedCallbackSecretsAccessRequest), event.Type)
	data, err := json.Marshal(event.Data)
	require.NoError(t, err)
	require.JSONEq(t, fmt.Sprintf(`{"delegatedRequestId":%q,"approvalRequestId":%q,"orgId":%q,"event":"secrets_management.access_request","externalId":%q}`,
		h.delegated.ID(), h.request.ID(), h.orgID, externalID), string(data))

	delegated, _ := h.current(t)
	require.Equal(t, 1, delegated.CallbackAttempts)
	require.Equal(t, callbackNow, *delegated.DecisionReadRequestedAt)
}

func TestHandleDelegatedCallback_AcceptsARepeatWithoutCountingWhileTheReadBackHoldsTheClaim(t *testing.T) {
	h := newDelegatedHarness(t)
	require.NoError(t, h.svc.HandleDelegatedCallback(t.Context(), h.callback(strp(callbackToken), externalID)))
	require.NoError(t, h.svc.HandleDelegatedCallback(t.Context(), h.callback(strp(callbackToken), externalID)))
	require.Len(t, h.outbox.events, 1)
	delegated, _ := h.current(t)
	require.Equal(t, 1, delegated.CallbackAttempts)
}

func TestHandleDelegatedCallback_RejectsARequestNotAwaitingADecisionWithoutCountingIt(t *testing.T) {
	h := newDelegatedHarness(t)
	_, err := h.stores.DelegatedRequests.Apply(t.Context(), h.delegated.ID(), models.TransitionDecide(true))
	require.NoError(t, err)
	beforeDelegated, beforeRequest := h.current(t)
	requireCallbackRejected(t, h.svc.HandleDelegatedCallback(t.Context(), h.callback(strp(callbackToken), externalID)))
	afterDelegated, afterRequest := h.current(t)
	require.Equal(t, beforeDelegated, afterDelegated)
	require.Equal(t, beforeRequest, afterRequest)
	require.Empty(t, h.outbox.events)
}

func (h *delegatedHarness) countAttempts(t *testing.T, n int) {
	t.Helper()
	for range n {
		_, err := h.stores.DelegatedRequests.IncrementCallbackAttempts(t.Context(), h.delegated.ID())
		require.NoError(t, err)
	}
}

func TestHandleDelegatedCallback_StillAcceptsTheCallbackAtTheLimit(t *testing.T) {
	h := newDelegatedHarness(t)
	h.countAttempts(t, 4)
	require.NoError(t, h.svc.HandleDelegatedCallback(t.Context(), h.callback(strp(callbackToken), externalID)))
	require.Len(t, h.outbox.events, 1)
	delegated, request := h.current(t)
	require.Equal(t, 5, delegated.CallbackAttempts)
	require.Equal(t, models.RequestStatusPending, request.Status)
}

func TestHandleDelegatedCallback_FailsTheRequestAndCancelsItsApprovalPastTheLimit(t *testing.T) {
	h := newDelegatedHarness(t)
	h.countAttempts(t, 5)
	requireCallbackRejected(t, h.svc.HandleDelegatedCallback(t.Context(), h.callback(strp(callbackToken), externalID)))
	require.Empty(t, h.outbox.events)
	delegated, request := h.current(t)
	require.Equal(t, models.DelegatedStatusFailed, delegated.Status)
	require.Contains(t, *delegated.Details.StatusReason, "more than 5 times")
	require.Equal(t, models.RequestStatusCancelled, request.Status)
	require.Equal(t, []string{h.request.ID()}, h.canceled)
}

func TestHandleDelegatedCallback_FailsTheDelegatedRowEvenWhenItsApprovalIsNoLongerPending(t *testing.T) {
	h := newDelegatedHarness(t)
	h.countAttempts(t, 5)
	locked, err := h.stores.Requests.FindByIDForUpdate(t.Context(), h.request.ID())
	require.NoError(t, err)
	require.NoError(t, locked.Cancel())
	_, err = h.stores.Requests.Save(t.Context(), locked)
	require.NoError(t, err)

	requireCallbackRejected(t, h.svc.HandleDelegatedCallback(t.Context(), h.callback(strp(callbackToken), externalID)))
	delegated, request := h.current(t)
	require.Equal(t, models.DelegatedStatusFailed, delegated.Status)
	require.Equal(t, models.RequestStatusCancelled, request.Status)
	require.Empty(t, h.canceled)
}

func TestCancelDelegatedRequest_ClosesBothRowsSoALaterDecisionIsRefused(t *testing.T) {
	h := newDelegatedHarness(t)
	canceled, err := h.svc.CancelDelegatedRequest(t.Context(), h.request.ID())
	require.NoError(t, err)
	require.Equal(t, models.RequestStatusCancelled, canceled.Status())
	delegated, _ := h.current(t)
	require.Equal(t, models.DelegatedStatusFailed, delegated.Status)
	//nolint:misspell // TS message text.
	require.Equal(t, "This request was cancelled in Infisical, so a decision made in ServiceNow no longer applies.", *delegated.Details.StatusReason)

	requireCallbackRejected(t, h.svc.HandleDelegatedCallback(t.Context(), h.callback(strp(callbackToken), externalID)))
}

func TestCancelDelegatedRequest_LeavesARequestNoLongerPendingAsItWas(t *testing.T) {
	h := newDelegatedHarness(t)
	_, err := h.svc.CancelDelegatedRequest(t.Context(), h.request.ID())
	require.NoError(t, err)
	beforeDelegated, beforeRequest := h.current(t)
	again, err := h.svc.CancelDelegatedRequest(t.Context(), h.request.ID())
	require.NoError(t, err)
	require.Nil(t, again)
	afterDelegated, afterRequest := h.current(t)
	require.Equal(t, beforeDelegated, afterDelegated)
	require.Equal(t, beforeRequest, afterRequest)
}

func TestRetryDelegatedDispatch_RefusesInTheOrderTheBlockersAreChecked(t *testing.T) {
	h := newDelegatedHarness(t)
	_, _, err := h.svc.RetryDelegatedDispatch(t.Context(), uuid.NewString())
	require.ErrorContains(t, err, "is not reviewed in an external approval system")

	_, _, err = h.svc.RetryDelegatedDispatch(t.Context(), h.request.ID())
	require.EqualError(t, err, "Only requests that failed to reach ServiceNow can be sent again")

	_, err = h.stores.DelegatedPolicies.DeleteByPolicyID(t.Context(), h.policy.ID())
	require.NoError(t, err)
	_, _, err = h.svc.RetryDelegatedDispatch(t.Context(), h.request.ID())
	require.EqualError(t, err, "The policy for this request no longer uses an external approval system. Create a new request instead.")

	_, err = h.svc.CancelDelegatedRequest(t.Context(), h.request.ID())
	require.NoError(t, err)
	_, _, err = h.svc.RetryDelegatedDispatch(t.Context(), h.request.ID())
	require.EqualError(t, err, "Only pending requests can be sent again")
}

func TestCreateDelegatedPolicy_RefusesOtherPolicyTypesAndTheDeferredProvider(t *testing.T) {
	h := newDelegatedHarness(t)
	_, err := h.svc.CreateDelegatedPolicy(t.Context(), nil, uuid.NewString(), service.DelegatedPolicyInput{Type: models.DelegatedPolicyTypeServiceNow})
	require.ErrorContains(t, err, "not found")

	_, err = h.svc.CreateDelegatedPolicy(t.Context(), nil, h.policy.ID(), service.DelegatedPolicyInput{Type: models.DelegatedPolicyTypeServiceNow, ConnectionID: uuid.NewString()})
	require.EqualError(t, err, "ServiceNow is not supported in this version")

	same := models.DelegatedPolicyTypeServiceNow
	unchanged, err := h.svc.UpdateDelegatedPolicy(t.Context(), nil, h.policy.ID(), &same, nil)
	require.NoError(t, err)
	require.Equal(t, h.policy.ID(), unchanged.PolicyID())

	_, err = h.svc.UpdateDelegatedPolicy(t.Context(), nil, uuid.NewString(), &same, nil)
	require.ErrorContains(t, err, "has no delegated approver configured")
}
