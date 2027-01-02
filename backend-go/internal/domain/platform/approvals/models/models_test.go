package models

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

var testNow = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

func strPtr(s string) *string { return &s }

func users(ids ...string) []Approver {
	out := make([]Approver, len(ids))
	for i, id := range ids {
		out[i] = UserApprover(id)
	}
	return out
}

func twoStepInput() *OpenRequestInput {
	return &OpenRequestInput{
		ProjectID:      "project-1",
		OrganizationID: "org-1",
		Policy: RequestPolicy{
			ID: "policy-1", Type: "fake", ScopeType: strPtr("project"), ScopeID: strPtr("scope-1"),
			Steps: []PolicyStep{
				{RequiredApprovals: 2, Approvers: users("alice", "bob")},
				{RequiredApprovals: 1, Approvers: []Approver{GroupApprover("security")}},
			},
		},
		Requester: UserRequester("requester", "Req", "req@example.com"),
		Payload:   json.RawMessage(`{"a":1}`),
	}
}

func identity(userID string, groups ...string) ApproverIdentity {
	return NewApproverIdentity(userID, groups)
}

func TestRequest_Open(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)
	steps := request.Steps()
	require.Equal(t, RequestStatusPending, request.Status())
	require.Equal(t, StepStatusInProgress, steps[0].Status)
	require.Equal(t, &testNow, steps[0].StartedAt)
	require.Equal(t, StepStatusPending, steps[1].Status)
	require.Nil(t, steps[1].StartedAt)
	require.Equal(t, "scope-1", *request.ScopeID())
	require.Equal(t, users("alice", "bob"), request.FirstStepApprovers())
	require.True(t, request.IsNew())
}

func TestRequest_OpenApproved(t *testing.T) {
	request := OpenApprovedRequest(twoStepInput(), testNow)
	require.Equal(t, RequestStatusApproved, request.Status())
	require.Equal(t, &testNow, request.AutoApprovedAt())
	for _, step := range request.Steps() {
		require.Equal(t, StepStatusCompleted, step.Status)
		require.Equal(t, &testNow, step.CompletedAt)
	}
}

func TestRequest_Approve(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)

	outcome, err := request.Approve(identity("alice"), nil, testNow)
	require.NoError(t, err)
	require.Equal(t, ReviewRecorded, outcome.Kind)
	require.Equal(t, 1, request.CurrentStepNumber())

	outcome, err = request.Approve(identity("bob"), strPtr("ok"), testNow)
	require.NoError(t, err)
	require.Equal(t, ReviewStepAdvanced, outcome.Kind)
	require.Equal(t, []Approver{GroupApprover("security")}, outcome.ApproversToNotify)
	require.Equal(t, 2, request.CurrentStepNumber())
	require.Equal(t, StepStatusCompleted, request.Steps()[0].Status)
	require.Equal(t, StepStatusInProgress, request.Steps()[1].Status)

	outcome, err = request.Approve(identity("carol", "security"), nil, testNow)
	require.NoError(t, err)
	require.True(t, outcome.CompletesRequest())
	require.Equal(t, RequestStatusApproved, request.Status())

	_, err = request.Approve(identity("dave", "security"), nil, testNow)
	require.ErrorContains(t, err, "Request is not pending")
}

func TestRequest_ApproveRefusals(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)

	_, err := request.Approve(identity("mallory"), nil, testNow)
	require.ErrorContains(t, err, "You are not an eligible approver for this step")
	require.Empty(t, request.Steps()[0].Approvals)

	_, err = request.Approve(identity("alice"), nil, testNow)
	require.NoError(t, err)
	_, err = request.Approve(identity("alice"), nil, testNow)
	require.ErrorContains(t, err, "You have already approved this request")
	require.Len(t, request.Steps()[0].Approvals, 1)
}

func TestRequest_Reject(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)
	outcome, err := request.Reject(identity("alice"), strPtr("no"), testNow)
	require.NoError(t, err)
	require.Equal(t, ReviewRejected, outcome.Kind)
	require.Equal(t, RequestStatusRejected, request.Status())
	require.Equal(t, DecisionRejected, request.Steps()[0].Approvals[0].Decision)

	request = OpenRequest(twoStepInput(), testNow)
	_, err = request.Reject(identity("mallory"), nil, testNow)
	require.ErrorContains(t, err, "You are not an eligible approver for this step")

	_, err = request.Approve(identity("alice"), nil, testNow)
	require.NoError(t, err)
	_, err = request.Reject(identity("alice"), nil, testNow)
	require.ErrorContains(t, err, "You have already approved this request")
	require.Equal(t, RequestStatusPending, request.Status())
}

func TestRequest_RejectAsRequester(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)
	_, err := request.RejectAsRequester("someone-else", nil, testNow)
	require.ErrorContains(t, err, "You are not an eligible approver for this step")
	require.Equal(t, RequestStatusPending, request.Status())

	input := twoStepInput()
	input.Requester = UserRequester("alice", "Alice", "alice@example.com")
	request = OpenRequest(input, testNow)
	_, err = request.Approve(identity("alice"), nil, testNow)
	require.NoError(t, err)
	_, err = request.RejectAsRequester("alice", nil, testNow)
	require.ErrorContains(t, err, "You have already approved this request")
	require.Equal(t, RequestStatusPending, request.Status())
}

func TestRequest_Bypass(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)
	_, err := request.Approve(identity("alice"), nil, testNow)
	require.NoError(t, err)
	require.NoError(t, request.Bypass("alice", testNow))
	require.Len(t, request.Steps()[0].Approvals, 1)
	require.Equal(t, RequestStatusApproved, request.Status())

	request = OpenRequest(twoStepInput(), testNow)
	require.NoError(t, request.Bypass("breaker", testNow))
	steps := request.Steps()
	require.Equal(t, StepStatusCompleted, steps[0].Status)
	require.Equal(t, StepStatusCompleted, steps[1].Status)
	require.Equal(t, "breaker", steps[0].Approvals[0].ApproverUserID)
	require.Equal(t, 3, request.BypassedApproverCount())
}

func TestRequest_CancelAndExpire(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)
	require.NoError(t, request.Cancel())
	require.Equal(t, RequestStatusCancelled, request.Status())
	require.ErrorContains(t, request.Cancel(), "Request is not pending")

	input := twoStepInput()
	expiry := testNow.Add(time.Hour)
	input.ExpiresAt = &expiry
	request = OpenRequest(input, testNow)
	require.ErrorContains(t, request.Expire(testNow), "Only a pending request past its expiry can expire")
	require.Equal(t, RequestStatusPending, request.Status())
	require.ErrorContains(t, request.AssertDecidable(testNow.Add(2*time.Hour)), "Request has expired")
	require.NoError(t, request.Expire(testNow.Add(2*time.Hour)))
	require.Equal(t, RequestStatusExpired, request.Status())

	require.False(t, OpenRequest(twoStepInput(), testNow).IsExpired(testNow.Add(1000*time.Hour)))
}

func TestRequest_IsRequestedBy(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)
	require.True(t, request.IsRequestedBy("requester", "org-1", false))
	require.False(t, request.IsRequestedBy("requester", "org-2", false))
	require.False(t, request.IsRequestedBy("requester", "org-1", true))

	input := twoStepInput()
	input.Requester = MachineIdentityRequester("machine", "M", "")
	request = OpenRequest(input, testNow)
	require.True(t, request.IsRequestedBy("machine", "org-1", true))
	require.False(t, request.IsRequestedBy("machine", "org-1", false))
}

func TestRequest_RestoreRoundTrip(t *testing.T) {
	record := OpenRequest(twoStepInput(), testNow).Record()
	restored := RestoreRequest(&record)
	require.Equal(t, record, restored.Record())
	require.Equal(t, RequestStatusPending, *restored.PersistedStatus())
	require.False(t, restored.RowChanged())
	require.NoError(t, restored.Cancel())
	require.True(t, restored.StatusChanged())
	require.Equal(t, RequestStatusPending, *restored.PersistedStatus())
}

func TestRequester_Validate(t *testing.T) {
	require.NoError(t, Requester{Name: "Infisical"}.Validate())
	both := Requester{UserID: strPtr("u"), MachineIdentityID: strPtr("m")}
	require.ErrorContains(t, both.Validate(), "A request names at most one requester")
}

func TestRequest_ResnapshotSteps(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)
	_, err := request.Approve(identity("alice"), nil, testNow)
	require.NoError(t, err)
	require.NoError(t, request.ResnapshotSteps([]PolicyStep{{RequiredApprovals: 1, Approvers: users("zed")}}, testNow))
	steps := request.Steps()
	require.Len(t, steps, 1)
	require.Empty(t, steps[0].Approvals)
	require.Equal(t, StepStatusInProgress, steps[0].Status)
	require.True(t, request.HasReplacedSteps())

	require.NoError(t, request.Cancel())
	require.ErrorContains(t, request.ResnapshotSteps(nil, testNow), "Request is not pending")
}

func TestRequest_RevisableReview(t *testing.T) {
	request := OpenRequestForRevision(twoStepInput(), testNow)
	require.Equal(t, ReviewModeRevisable, request.ReviewMode())
	_, err := request.Approve(identity("alice"), nil, testNow)
	require.ErrorContains(t, err, "Request is not pending")

	_, err = request.Review("alice", DecisionApproved, nil, testNow)
	require.NoError(t, err)
	_, err = request.Review("bob", DecisionApproved, nil, testNow)
	require.NoError(t, err)
	stepID := request.Steps()[0].ID
	live := map[string]map[string]struct{}{stepID: {"alice": {}}}
	require.Equal(t, &ReviewShortfall{StepNumber: 1, RequiredApprovals: 2, ApprovedCount: 1}, request.ReviewShortfall(live))

	_, err = request.Review("bob", DecisionRejected, nil, testNow)
	require.NoError(t, err)
	require.True(t, request.HasRejection())
	require.True(t, request.IsOpen())
	require.Len(t, request.Steps()[0].Approvals, 2)
}

func newTestPolicy(t *testing.T, mutate func(*NewPolicyInput)) *Policy {
	t.Helper()
	in := NewPolicyInput{
		ProjectID: "project-1", OrganizationID: "org-1", Type: "fake", Name: "policy",
		Conditions: json.RawMessage(`{"c":1}`), Constraints: json.RawMessage(`{}`),
		Steps: []PolicyStep{{RequiredApprovals: 1, Approvers: users("alice")}},
	}
	if mutate != nil {
		mutate(&in)
	}
	policy, err := NewPolicy(&in, testNow)
	require.NoError(t, err)
	return policy
}

func TestPolicy_Create(t *testing.T) {
	policy := newTestPolicy(t, nil)
	require.Equal(t, EnforcementHard, policy.EnforcementLevel())
	require.False(t, policy.BypassForMachineIdentities())
	require.True(t, *policy.Record().IsActive)

	_, err := NewPolicy(&NewPolicyInput{Steps: []PolicyStep{{RequiredApprovals: 1}}}, testNow)
	require.EqualError(t, err, "Step 1 has no approvers. Add at least one approver to the step.")

	_, err = NewPolicy(&NewPolicyInput{Steps: []PolicyStep{
		{RequiredApprovals: 1, Approvers: users("a")},
		{RequiredApprovals: 2, Approvers: users("a", "a")},
	}}, testNow)
	require.EqualError(t, err, "Step 2 requires 2 approvals but only has 1 approver. Add approvers to the step or lower its required approvals.")

	_, err = NewPolicy(&NewPolicyInput{Steps: []PolicyStep{{RequiredApprovals: 5, Approvers: []Approver{GroupApprover("g")}}}}, testNow)
	require.NoError(t, err)
}

func TestPolicy_ResolveExpiry(t *testing.T) {
	policy := newTestPolicy(t, func(in *NewPolicyInput) { in.MaxRequestTTL = strPtr("1h") })
	expiry, err := policy.ResolveExpiry("30m", testNow)
	require.NoError(t, err)
	require.Equal(t, testNow.Add(30*time.Minute), *expiry)

	_, err = policy.ResolveExpiry("2h", testNow)
	require.EqualError(t, err, "Expiration time exceeds the maximum allowed TTL of 1h")

	expiry, err = policy.ResolveExpiry("", testNow)
	require.NoError(t, err)
	require.Nil(t, expiry)
}

func TestPolicy_AllowsBypassBy(t *testing.T) {
	hard := newTestPolicy(t, func(in *NewPolicyInput) { in.Bypassers = users("alice") })
	require.False(t, hard.AllowsBypassBy(identity("alice")))

	soft := newTestPolicy(t, func(in *NewPolicyInput) { in.EnforcementLevel = EnforcementSoft })
	require.True(t, soft.AllowsBypassBy(identity("anyone")))

	named := newTestPolicy(t, func(in *NewPolicyInput) {
		in.EnforcementLevel = EnforcementSoft
		in.Bypassers = []Approver{UserApprover("alice"), GroupApprover("oncall")}
	})
	require.True(t, named.AllowsBypassBy(identity("alice")))
	require.True(t, named.AllowsBypassBy(identity("bob", "oncall")))
	require.False(t, named.AllowsBypassBy(identity("carol")))
}

func TestPolicy_Edit(t *testing.T) {
	policy := newTestPolicy(t, nil)
	badSteps := []PolicyStep{{RequiredApprovals: 1}}
	require.Error(t, policy.Edit(&PolicyEdit{Name: strPtr("renamed"), Steps: &badSteps}))
	require.Equal(t, "policy", policy.Name())
	require.Equal(t, PolicyChanges{}, policy.PendingChanges())

	require.NoError(t, policy.Edit(&PolicyEdit{Name: strPtr("renamed")}))
	require.Equal(t, PolicyChanges{Row: true}, policy.PendingChanges())

	require.True(t, policy.IsUnchangedSince(testNow))
	require.False(t, policy.IsUnchangedSince(testNow.Add(time.Millisecond)))
}

func TestShortfallOf(t *testing.T) {
	require.Nil(t, ShortfallOf(2, 2))
	require.Equal(t, ShortfallNoApprovers, ShortfallOf(1, 0).Kind)
	require.Equal(t, ShortfallTooFewApprovers, ShortfallOf(3, 2).Kind)
}

func TestParseBypassReason(t *testing.T) {
	reason, err := ParseBypassReason("  production outage  ")
	require.NoError(t, err)
	require.Equal(t, "production outage", reason)
	_, err = ParseBypassReason("   short   ")
	require.EqualError(t, err, "A bypass reason of at least 10 characters is required to bypass approvals")
}

func TestGrant(t *testing.T) {
	request := OpenRequest(twoStepInput(), testNow)
	expiry := testNow.Add(time.Hour)
	grant := IssueGrant(request, json.RawMessage(`{"x":1}`), &expiry, nil, testNow)
	require.Equal(t, GrantStatusActive, grant.Status())
	require.True(t, grant.IsHeldBy("requester", false))
	require.False(t, grant.IsHeldBy("requester", true))
	require.False(t, grant.Record().IsBreakGlass)
	require.Nil(t, grant.PersistedStatus())

	breakGlass := IssueGrant(request, nil, nil, strPtr("production outage"), testNow)
	require.True(t, breakGlass.Record().IsBreakGlass)
	require.Equal(t, "production outage", *breakGlass.Record().BypassReason)

	require.Equal(t, GrantStatusExpired, grant.EffectiveStatus(testNow.Add(2*time.Hour)))
	require.Equal(t, GrantStatusActive, grant.Status())
	require.False(t, grant.IsActive(testNow.Add(2*time.Hour)))

	require.NoError(t, grant.Revoke(strPtr("admin"), strPtr("no longer needed"), testNow))
	require.Equal(t, GrantStatusRevoked, grant.Status())
	require.EqualError(t, grant.Revoke(strPtr("admin"), nil, testNow), "Grant is not active")
}

func TestParseDuration(t *testing.T) {
	for input, want := range map[string]time.Duration{"30m": 30 * time.Minute, "4h": 4 * time.Hour, "7d": 168 * time.Hour, "1500": 1500 * time.Millisecond, "2 days": 48 * time.Hour} {
		got, ok := ParseDuration(input)
		require.True(t, ok, input)
		require.Equal(t, want, got, input)
	}
	_, ok := ParseDuration("soon")
	require.False(t, ok)
}
