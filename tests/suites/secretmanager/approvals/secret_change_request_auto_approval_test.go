package approvals_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/incidentio"
	"github.com/Infisical/infisical/tests/fakes/jira"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const maxAutoApprovalAttempts = 3

// ticketNumber gives every seeded ticket its own key, so a test's second ticket never
// replaces its first on the fake site.
var ticketNumber atomic.Int64

func TestSecretApprovalRequest_AutoApproval(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should approve a request on a submitted Jira ticket that passes every check, and merge it with no review", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, doneTicketRule)
		held := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)
		key := p.seedTicket(t, "Done", time.Now().Add(-time.Hour))

		// Action
		res := submitAutoApproval(t, p.committer, held.ID, p.ticket(key))

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "submitting returned %s", apierr.Body(res.Body))
		require.NotNil(t, res.JSON200.AutoApprovedAt)
		require.EqualValues(t, maxAutoApprovalAttempts-1, res.JSON200.AutoApprovalAttemptsRemaining)
		merge(t, p.committer, held.ID)
		require.Equal(t, "value", secretmanager.GetSecret(t, p.proj, "dev", "API_KEY").Value)
	})

	t.Run("should approve a request in the background, with nothing submitted, when the requester is in a group the rule names", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		releasers := projectGroup(t, proj, committer)
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{},
			Rules:  []autoApprovalRule{trustedRequesterRule("group:" + releasers.ID.String())},
		}))

		// Action
		held := heldRequest(t, proj, createSecret(t, committer, proj, "API_KEY", "value").Body)

		// Assert
		outcome := waitForAutoApprovalOutcome(t, reviewer, held.ID)
		require.NotNil(t, outcome.AutoApprovedAt)
		require.Equal(t, maxAutoApprovalAttempts, outcome.AttemptsRemaining)
		merge(t, committer, held.ID)
		require.Equal(t, "value", secretmanager.GetSecret(t, proj, "dev", "API_KEY").Value)
	})

	t.Run("should leave the request to its approvers when the submitted ticket is in To Do and the rule wants Done", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, doneTicketRule)
		held := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)
		key := p.seedTicket(t, "To Do", time.Now().Add(-time.Hour))

		// Action
		res := submitAutoApproval(t, p.committer, held.ID, p.ticket(key))

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "submitting returned %s", apierr.Body(res.Body))
		require.Nil(t, res.JSON200.AutoApprovedAt)
		require.Equal(t, []string{"status isn't Done"}, readAutoApproval(t, p.reviewer, held.ID).failedReasons())
		requireMergeRefused(t, p.committer, held.ID, "needs 1 approval(s) on step 1 and has 0")
		require.Empty(t, secretmanager.ListSecrets(t, p.proj, "dev"))

		approve(t, p.reviewer, held.ID)
		merge(t, p.committer, held.ID)
		require.Equal(t, "value", secretmanager.GetSecret(t, p.proj, "dev", "API_KEY").Value)
	})

	t.Run("should not approve a second request on a ticket that already approved one", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, func(conn *fixture.AppConnection) autoApprovalRule {
			return ticketRule(ticketCheck(conn, "status", "Done"), ticketCheck(conn, "not-used-before"))
		})
		key := p.seedTicket(t, "Done", time.Now().Add(-time.Hour))
		first := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "FIRST", "value").Body)
		second := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "SECOND", "value").Body)
		require.NotNil(t, submitAutoApproval(t, p.committer, first.ID, p.ticket(key)).JSON200.AutoApprovedAt)

		// Action
		res := submitAutoApproval(t, p.committer, second.ID, p.ticket(key))

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "submitting returned %s", apierr.Body(res.Body))
		require.Nil(t, res.JSON200.AutoApprovedAt)
		require.EqualValues(t, maxAutoApprovalAttempts-1, res.JSON200.AutoApprovalAttemptsRemaining)
		require.Equal(t, []string{"Jira ticket " + key + " was already used for another request"},
			readAutoApproval(t, p.reviewer, second.ID).failedReasons())
	})

	t.Run("should approve a request the background check refused once the requester joins the group, without using an attempt in the background", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		releasers := projectGroup(t, proj)
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{},
			Rules:  []autoApprovalRule{trustedRequesterRule("group:" + releasers.ID.String())},
		}))
		held := heldRequest(t, proj, createSecret(t, committer, proj, "API_KEY", "value").Body)
		refused := waitForAutoApprovalOutcome(t, reviewer, held.ID)
		require.Nil(t, refused.AutoApprovedAt)
		require.Equal(t, maxAutoApprovalAttempts, refused.AttemptsRemaining)
		releasers.AddUser(t, committer)

		// Action
		res := submitAutoApproval(t, committer, held.ID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "submitting returned %s", apierr.Body(res.Body))
		require.NotNil(t, res.JSON200.AutoApprovedAt)
		require.EqualValues(t, maxAutoApprovalAttempts-1, res.JSON200.AutoApprovalAttemptsRemaining)
	})

	t.Run("should let the opener check again and approve a request whose background check couldn't reach incident.io", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		conn := fixture.NewAppConnection(t, tn, fixture.IncidentIoAPIKeyAppConnection)
		incidentIo := incidentio.Open(t, conn.FakenetAdmin(t), conn.Nonce())
		incidentIo.Seed(t,
			incidentio.Schedules(incidentio.Schedule{ID: "01HSCHEDULEPRIMARY", Name: "Primary"}),
			incidentio.Shifts(incidentio.Shift{
				ScheduleID: "01HSCHEDULEPRIMARY",
				UserEmail:  committer.Email,
				StartAt:    time.Now().Add(-time.Hour),
				EndAt:      time.Now().Add(time.Hour),
			}))
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{},
			Rules:  []autoApprovalRule{onCallRule(conn)},
		}))
		incidentIo.Fail(t, http.MethodGet, "/v2/schedule_entries", http.StatusServiceUnavailable, fakenet.Times(4))
		held := heldRequest(t, proj, createSecret(t, committer, proj, "API_KEY", "value").Body)
		outage := waitForAutoApprovalOutcome(t, reviewer, held.ID)
		require.Nil(t, outage.AutoApprovedAt)
		require.Len(t, outage.failedReasons(), 1)
		require.Contains(t, outage.failedReasons()[0], "Couldn't read who is on call in Primary")
		require.True(t, readAutoApproval(t, committer, held.ID).CanRetry)
		require.False(t, readAutoApproval(t, reviewer, held.ID).CanRetry)

		// Action
		res := submitAutoApproval(t, committer, held.ID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "checking again returned %s", apierr.Body(res.Body))
		require.NotNil(t, res.JSON200.AutoApprovedAt)
		require.EqualValues(t, maxAutoApprovalAttempts-1, res.JSON200.AutoApprovalAttemptsRemaining)
		require.False(t, readAutoApproval(t, committer, held.ID).CanRetry)
		merge(t, committer, held.ID)
		require.Equal(t, "value", secretmanager.GetSecret(t, proj, "dev", "API_KEY").Value)
	})

	t.Run("should show the rule outcome to an approver but not to an opener who is not one", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, doneTicketRule)
		held := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)
		key := p.seedTicket(t, "To Do", time.Now().Add(-time.Hour))
		submitAutoApproval(t, p.committer, held.ID, p.ticket(key))

		// Action
		asOpener := readAutoApproval(t, p.committer, held.ID)
		asApprover := readAutoApproval(t, p.reviewer, held.ID)

		// Assert
		require.Nil(t, asOpener.Outcome)
		require.Len(t, asOpener.Inputs, 1)
		require.NotNil(t, asApprover.Outcome)
		require.Equal(t, []string{"status isn't Done"}, asApprover.failedReasons())
	})
}

func TestSecretApprovalRequest_AutoApprovalRejection(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should take back an auto-approval when an approver rejects, and refuse to auto-approve the request again", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, doneTicketRule)
		held := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)
		key := p.seedTicket(t, "Done", time.Now().Add(-time.Hour))
		require.NotNil(t, submitAutoApproval(t, p.committer, held.ID, p.ticket(key)).JSON200.AutoApprovedAt)

		// Action
		reject(t, p.reviewer, held.ID)

		// Assert
		require.Nil(t, readAutoApproval(t, p.reviewer, held.ID).AutoApprovedAt)
		requireMergeRefused(t, p.committer, held.ID, "needs 1 approval(s) on step 1 and has 0")
		resubmit := submitAutoApproval(t, p.committer, held.ID, p.ticket(p.seedTicket(t, "Done", time.Now().Add(-time.Hour))))
		require.Equal(t, http.StatusBadRequest, resubmit.StatusCode())
		require.Equal(t, "An approver rejected this secret approval request, so it can't be auto-approved. It needs a review from its approvers.",
			resubmit.JSON400.Message)
		require.Empty(t, secretmanager.ListSecrets(t, p.proj, "dev"))
	})

	t.Run("should merge a request whose auto-approval was rejected once the approver changes their review to an approval", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, doneTicketRule)
		held := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)
		key := p.seedTicket(t, "Done", time.Now().Add(-time.Hour))
		submitAutoApproval(t, p.committer, held.ID, p.ticket(key))
		reject(t, p.reviewer, held.ID)

		// Action
		approve(t, p.reviewer, held.ID)

		// Assert
		merge(t, p.committer, held.ID)
		require.Equal(t, "value", secretmanager.GetSecret(t, p.proj, "dev", "API_KEY").Value)
	})

	t.Run("should still merge an auto-approved request with no review after it is closed and reopened", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, doneTicketRule)
		held := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "API_KEY", "value").Body)
		key := p.seedTicket(t, "Done", time.Now().Add(-time.Hour))
		submitAutoApproval(t, p.committer, held.ID, p.ticket(key))
		closeRequest(t, p.committer, held.ID)

		// Action
		reopenRequest(t, p.committer, held.ID)

		// Assert
		merge(t, p.committer, held.ID)
		require.Equal(t, "value", secretmanager.GetSecret(t, p.proj, "dev", "API_KEY").Value)
	})
}

func TestSecretApprovalRequest_AutoApprovalMachineIdentity(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should write a machine identity's change directly, with no request to submit a ticket for, when identities bypass", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, doneTicketRule, func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.BypassForMachineIdentities = new(true)
		})
		identity := p.proj.NewMachineIdentity(t, fixture.WithRoles("member"))

		// Action
		res := createSecret(t, identity, p.proj, "API_KEY", "value")

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "writing returned %s", apierr.Body(res.Body))
		require.Equal(t, "value", secretmanager.GetSecret(t, p.proj, "dev", "API_KEY").Value)
		require.Zero(t, openRequestCount(t, p.proj))
	})

	t.Run("should hold a machine identity's change and approve it on the ticket the identity submits when identities don't bypass", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, doneTicketRule)
		identity := p.proj.NewMachineIdentity(t, fixture.WithRoles("member"))
		held := heldRequest(t, p.proj, createSecret(t, identity, p.proj, "API_KEY", "value").Body)
		key := p.seedTicket(t, "Done", time.Now().Add(-time.Hour))

		// Action
		res := submitAutoApproval(t, identity, held.ID, p.ticket(key))

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "submitting returned %s", apierr.Body(res.Body))
		require.NotNil(t, res.JSON200.AutoApprovedAt)
		merge(t, p.reviewer, held.ID)
		require.Equal(t, "value", secretmanager.GetSecret(t, p.proj, "dev", "API_KEY").Value)
	})

	t.Run("should refuse a user submitting a machine identity's request for auto-approval", func(t *testing.T) {
		t.Parallel()

		// Setup
		p := newJiraProtectedProject(t, h, doneTicketRule)
		identity := p.proj.NewMachineIdentity(t, fixture.WithRoles("member"))
		held := heldRequest(t, p.proj, createSecret(t, identity, p.proj, "API_KEY", "value").Body)
		key := p.seedTicket(t, "Done", time.Now().Add(-time.Hour))

		// Action
		res := submitAutoApproval(t, p.reviewer, held.ID, p.ticket(key))

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Nil(t, readAutoApproval(t, p.reviewer, held.ID).AutoApprovedAt)
	})

	t.Run("should approve a machine identity's request in the background when a rule names it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		deployer := proj.NewMachineIdentity(t, fixture.WithRoles("member"))
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{},
			Rules:  []autoApprovalRule{trustedRequesterRule("identity:" + deployer.ID.String())},
		}))

		// Action
		held := heldRequest(t, proj, createSecret(t, deployer, proj, "API_KEY", "value").Body)

		// Assert
		require.NotNil(t, waitForAutoApprovalOutcome(t, reviewer, held.ID).AutoApprovedAt)
		merge(t, reviewer, held.ID)
		require.Equal(t, "value", secretmanager.GetSecret(t, proj, "dev", "API_KEY").Value)
	})

	t.Run("should approve a machine identity's request in the background when it is in a group the rule names", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		deployer := proj.NewMachineIdentity(t, fixture.WithRoles("member"))
		bots := projectGroup(t, proj)
		bots.AddIdentity(t, deployer)
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{},
			Rules:  []autoApprovalRule{trustedRequesterRule("group:" + bots.ID.String())},
		}))

		// Action
		held := heldRequest(t, proj, createSecret(t, deployer, proj, "API_KEY", "value").Body)

		// Assert
		require.NotNil(t, waitForAutoApprovalOutcome(t, reviewer, held.ID).AutoApprovedAt)
	})

	t.Run("should approve neither another identity nor a user when the rule names one identity", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		deployer := proj.NewMachineIdentity(t, fixture.WithPrincipalName("deployer"), fixture.WithRoles("member"))
		other := proj.NewMachineIdentity(t, fixture.WithRoles("member"))
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{},
			Rules:  []autoApprovalRule{trustedRequesterRule("identity:" + deployer.ID.String())},
		}))

		// Action
		byIdentity := heldRequest(t, proj, createSecret(t, other, proj, "BY_IDENTITY", "value").Body)
		byUser := heldRequest(t, proj, createSecret(t, committer, proj, "BY_USER", "value").Body)

		// Assert
		for _, held := range []request{byIdentity, byUser} {
			outcome := waitForAutoApprovalOutcome(t, reviewer, held.ID)
			require.Nil(t, outcome.AutoApprovedAt)
			require.Equal(t, []string{"The requester isn't " + deployer.Name}, outcome.failedReasons())
		}
		require.Empty(t, secretmanager.ListSecrets(t, proj, "dev"))
	})

	t.Run("should refuse a rule naming a machine identity that isn't in the project, and create no policy", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		outsider := tn.NewMachineIdentity(t)
		body := policyBody(t, proj, reviewer, autoApprovalConfig{
			Inputs: []autoApprovalInput{},
			Rules:  []autoApprovalRule{trustedRequesterRule("identity:" + outsider.ID.String())},
		})

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), body)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t,
			fmt.Sprintf("Rule 'trusted requester' checks for machine identity '%s', which isn't a member of the policy's project", outsider.ID),
			res.JSON400.Message)
		require.Nil(t, policyAt(t, proj, "dev", "/"))
	})
}

func TestSecretApprovalRequest_AutoApprovalBreakGlass(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should let a bypasser merge a request no rule approved, without a review, under soft enforcement", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		conn := fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
		newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{ticketInput(conn)},
			Rules:  []autoApprovalRule{doneTicketRule(conn)},
		}), func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
			b.EnforcementLevel = new(api.CreateSecretApprovalPolicyJSONBodyEnforcementLevelSoft)
			b.Bypassers = bypasserItems(t, []policyMember{userMember(committer)})
		})
		p := jiraProtectedProject{proj: proj, committer: committer, reviewer: reviewer, jiraConn: conn,
			site: jira.Open(t, conn.FakenetAdmin(t), conn.Nonce())}
		held := heldRequest(t, p.proj, createSecret(t, committer, p.proj, "API_KEY", "value").Body)
		key := p.seedTicket(t, "To Do", time.Now().Add(-time.Hour))
		require.Nil(t, submitAutoApproval(t, committer, held.ID, p.ticket(key)).JSON200.AutoApprovedAt)

		// Action
		res, err := committer.API.MergeSecretApprovalRequestWithResponse(t.Context(), held.ID,
			api.MergeSecretApprovalRequestJSONRequestBody{BypassReason: new("Jira is down during an outage")})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "bypassing returned %s", apierr.Body(res.Body))
		require.Equal(t, "Jira is down during an outage", getRequest(t, p.proj, held.ID).BypassReason)
		require.Equal(t, "value", secretmanager.GetSecret(t, p.proj, "dev", "API_KEY").Value)
	})
}

func TestSecretApprovalRequest_AutoApprovalTicketTiming(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	for _, tc := range []struct {
		constraint, approves, refuses, reason string
		passOffset                            time.Duration
	}{
		{"created-after-change", "after", "before", "was created before the secret change", time.Hour},
		{"created-before-change", "before", "after", "was created after the secret change", -time.Hour},
	} {
		t.Run(fmt.Sprintf("should approve a ticket created %s the change and refuse one created %s it when the rule checks %s", tc.approves, tc.refuses, tc.constraint), func(t *testing.T) {
			t.Parallel()

			// Setup
			p := newJiraProtectedProject(t, h, func(conn *fixture.AppConnection) autoApprovalRule {
				return ticketRule(ticketCheck(conn, tc.constraint))
			})
			passing := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "PASSING", "value").Body)
			failing := heldRequest(t, p.proj, createSecret(t, p.committer, p.proj, "FAILING", "value").Body)
			passingKey := p.seedTicket(t, "Done", readAutoApproval(t, p.reviewer, passing.ID).CreatedAt.Add(tc.passOffset))
			failingKey := p.seedTicket(t, "Done", readAutoApproval(t, p.reviewer, failing.ID).CreatedAt.Add(-tc.passOffset))

			// Action
			approved := submitAutoApproval(t, p.committer, passing.ID, p.ticket(passingKey))
			refused := submitAutoApproval(t, p.committer, failing.ID, p.ticket(failingKey))

			// Assert
			require.Equalf(t, http.StatusOK, approved.StatusCode(), "submitting returned %s", apierr.Body(approved.Body))
			require.NotNil(t, approved.JSON200.AutoApprovedAt)
			require.Equalf(t, http.StatusOK, refused.StatusCode(), "submitting returned %s", apierr.Body(refused.Body))
			require.Nil(t, refused.JSON200.AutoApprovedAt)
			reasons := readAutoApproval(t, p.reviewer, failing.ID).failedReasons()
			require.Len(t, reasons, 1)
			require.Contains(t, reasons[0], failingKey+" "+tc.reason)
		})
	}
}

func TestAutoApprovalCatalog_SecretChangeOnlyChecks(t *testing.T) {
	t.Parallel()
	h := harness.From(t)
	timingChecks := []string{"created-after-change", "created-before-change"}

	t.Run("should offer the ticket timing checks to secret change policies", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)

		// Action
		res, err := tn.Admin.API.GetSecretApprovalPolicyAutoApprovalCatalogWithResponse(t.Context(),
			&api.GetSecretApprovalPolicyAutoApprovalCatalogParams{ProjectId: proj.ID})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Subset(t, ticketChecksIn(t, res.Body), timingChecks)
	})

	t.Run("should not offer the ticket timing checks to PAM access policies", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
		folderID := newPamFolder(t, tn)

		// Action
		res, err := tn.Admin.API.GetPamAccessApprovalPolicyAutoApprovalCatalogWithResponse(t.Context(),
			&api.GetPamAccessApprovalPolicyAutoApprovalCatalogParams{Scope: "pam-folder", Id: folderID})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		checks := ticketChecksIn(t, res.Body)
		require.Contains(t, checks, "status")
		for _, check := range timingChecks {
			require.NotContains(t, checks, check)
		}
	})

	t.Run("should refuse a PAM access policy that uses a ticket timing check or names a machine identity", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		jiraConn := fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
		folderID := newPamFolder(t, tn)
		identity := tn.NewMachineIdentity(t)
		cases := []struct {
			config  autoApprovalConfig
			message string
		}{
			{
				autoApprovalConfig{Inputs: []autoApprovalInput{ticketInput(jiraConn)}, Rules: []autoApprovalRule{ticketRule(ticketCheck(jiraConn, "created-after-change"))}},
				"Rule 'jira ticket': 'Jira ticket was created after the secret change' from Jira can't be used for auto-approval on this type of policy",
			},
			{
				autoApprovalConfig{Inputs: []autoApprovalInput{}, Rules: []autoApprovalRule{trustedRequesterRule("identity:" + identity.ID.String())}},
				"Rule 'trusted requester': 'Requester is' can't name machine identities on this type of policy",
			},
		}

		for _, c := range cases {
			// Action
			res, err := tn.Admin.API.CreatePamAccessApprovalPolicyWithBodyWithResponse(t.Context(), "application/json",
				jsonBody(t, map[string]any{
					"scope":        "pam-folder",
					"scopeId":      folderID,
					"name":         "pam-" + id.Short(),
					"steps":        []map[string]any{{"requiredApprovals": 1, "approvers": []map[string]any{{"type": "user", "id": tn.Admin.ID}}}},
					"conditions":   []any{},
					"constraints":  map[string]any{"accessDuration": map[string]any{"min": "1m", "max": "1h"}},
					"autoApproval": c.config,
				}))

			// Assert
			require.NoError(t, err)
			require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "%s", apierr.Body(res.Body))
			require.Equal(t, c.message, res.JSON400.Message)
		}
	})
}

// jiraProtectedProject is a project whose dev:/ is under a policy with one Jira ticket
// rule, a committer who writes, a separate reviewer the policy names, and the Jira site
// the connection reads tickets from.
type jiraProtectedProject struct {
	proj      *fixture.Project
	committer *harness.Principal
	reviewer  *harness.Principal
	jiraConn  *fixture.AppConnection
	site      *jira.ControlPlane
}

func newJiraProtectedProject(t *testing.T, h *harness.Stack, rule func(*fixture.AppConnection) autoApprovalRule, configs ...policyConfig) jiraProtectedProject {
	t.Helper()
	tn := h.NewTenant(t)
	proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
	committer := proj.NewUser(t, fixture.WithPrincipalName("committer"))
	reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
	conn := fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
	newPolicy(t, proj, []policyMember{userMember(reviewer)}, append([]policyConfig{withAutoApproval(t, autoApprovalConfig{
		Inputs: []autoApprovalInput{ticketInput(conn)},
		Rules:  []autoApprovalRule{rule(conn)},
	})}, configs...)...)
	return jiraProtectedProject{
		proj:      proj,
		committer: committer,
		reviewer:  reviewer,
		jiraConn:  conn,
		site:      jira.Open(t, conn.FakenetAdmin(t), conn.Nonce()),
	}
}

// seedTicket adds a PAY ticket with the status and creation time given and returns its key.
func (p jiraProtectedProject) seedTicket(t *testing.T, status string, created time.Time) string {
	t.Helper()
	key := fmt.Sprintf("PAY-%d", ticketNumber.Add(1))
	p.site.Seed(t, jira.Issues(jira.Issue{
		ID:         uuid.NewString(),
		Key:        key,
		Status:     status,
		ProjectKey: "PAY",
		IssueType:  "Task",
		Created:    created.UTC().Format("2006-01-02T15:04:05.000-0700"),
	}))
	return key
}

func (p jiraProtectedProject) ticket(key string) autoApprovalInputValue {
	return autoApprovalInputValue{ConnectionID: p.jiraConn.ID, Subject: "submitted-ticket", Value: key}
}

func doneTicketRule(conn *fixture.AppConnection) autoApprovalRule {
	return ticketRule(ticketCheck(conn, "status", "Done"), ticketCheck(conn, "project", "PAY"))
}

func ticketRule(checks ...autoApprovalCondition) autoApprovalRule {
	return autoApprovalRule{Name: "jira ticket", Conditions: checks}
}

func ticketCheck(conn *fixture.AppConnection, constraint string, values ...string) autoApprovalCondition {
	return autoApprovalCondition{ConnectionID: &conn.ID, Subject: "submitted-ticket", Constraint: constraint, Values: append([]string{}, values...)}
}

// projectGroup is a group that is a member of the project, holding the users given.
func projectGroup(t *testing.T, proj *fixture.Project, users ...*harness.Principal) *fixture.Group {
	t.Helper()
	group := fixture.NewGroup(t, proj.Tenant())
	if len(users) > 0 {
		group.AddUser(t, users...)
	}
	proj.GrantGroup(t, group)
	return group
}

type autoApprovalInputValue struct {
	ConnectionID uuid.UUID `json:"connectionId"`
	Subject      string    `json:"subject"`
	Value        string    `json:"value"`
}

func submitAutoApproval(t *testing.T, actor *harness.Principal, requestID uuid.UUID, values ...autoApprovalInputValue) *api.SubmitSecretApprovalRequestAutoApprovalResponse {
	t.Helper()
	res, err := actor.API.SubmitSecretApprovalRequestAutoApprovalWithBodyWithResponse(t.Context(), requestID, "application/json",
		jsonBody(t, map[string]any{"autoApprovalInputs": append([]autoApprovalInputValue{}, values...)}))
	require.NoError(t, err)
	return res
}

// requestAutoApproval is the auto-approval part of a request as one reader sees it.
// Outcome is nil for a reader the request does not show the rule outcome to.
type requestAutoApproval struct {
	CreatedAt         time.Time  `json:"createdAt"`
	AutoApprovedAt    *time.Time `json:"autoApprovedAt"`
	AttemptsRemaining int        `json:"autoApprovalAttemptsRemaining"`
	CanRetry          bool       `json:"canRetryAutoApproval"`
	Inputs            []any      `json:"autoApprovalInputs"`
	Outcome           *struct {
		Rules []struct {
			Passed     bool `json:"passed"`
			Conditions []struct {
				Passed bool    `json:"passed"`
				Reason *string `json:"reason"`
			} `json:"conditions"`
		} `json:"rules"`
	} `json:"autoApproval"`
}

func (r requestAutoApproval) failedReasons() []string {
	var reasons []string
	if r.Outcome == nil {
		return reasons
	}
	for _, rule := range r.Outcome.Rules {
		for _, condition := range rule.Conditions {
			if !condition.Passed && condition.Reason != nil {
				reasons = append(reasons, *condition.Reason)
			}
		}
	}
	return reasons
}

func readAutoApproval(t *testing.T, reader *harness.Principal, requestID uuid.UUID) requestAutoApproval {
	t.Helper()
	res, err := reader.API.GetSecretApprovalRequestWithResponse(t.Context(), requestID)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reading request %s returned %s", requestID, apierr.Body(res.Body))
	var out struct {
		Approval requestAutoApproval `json:"approval"`
	}
	require.NoErrorf(t, json.Unmarshal(res.Body, &out), "reading the request: %s", res.Body)
	return out.Approval
}

// waitForAutoApprovalOutcome waits for the background check, which stores its outcome
// whether or not a rule passed. reader must be one the request shows the outcome to.
func waitForAutoApprovalOutcome(t *testing.T, reader *harness.Principal, requestID uuid.UUID) requestAutoApproval {
	t.Helper()
	outcome, err := wait.For(t.Context(), func(context.Context) (requestAutoApproval, bool, error) {
		state := readAutoApproval(t, reader, requestID)
		return state, state.Outcome != nil, nil
	})
	require.NoErrorf(t, err, "waiting for request %s to be checked against its auto-approval rules", requestID)
	return outcome
}

func reject(t *testing.T, reviewer *harness.Principal, id uuid.UUID) {
	t.Helper()
	res, err := reviewer.API.ReviewSecretApprovalRequestWithResponse(t.Context(), id,
		api.ReviewSecretApprovalRequestJSONRequestBody{Status: api.ReviewSecretApprovalRequestJSONBodyStatusRejected})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "rejecting %s returned %s", id, apierr.Body(res.Body))
}

func reopenRequest(t *testing.T, actor *harness.Principal, id uuid.UUID) {
	t.Helper()
	res, err := actor.API.UpdateSecretApprovalRequestStatusWithResponse(t.Context(), id,
		api.UpdateSecretApprovalRequestStatusJSONRequestBody{Status: api.UpdateSecretApprovalRequestStatusJSONBodyStatusOpen})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reopening %s returned %s", id, apierr.Body(res.Body))
}

func requireMergeRefused(t *testing.T, actor *harness.Principal, id uuid.UUID, message string) {
	t.Helper()
	res, err := actor.API.MergeSecretApprovalRequestWithResponse(t.Context(), id, api.MergeSecretApprovalRequestJSONRequestBody{})
	require.NoError(t, err)
	require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "merging %s returned %s", id, apierr.Body(res.Body))
	require.Contains(t, res.JSON400.Message, message)
}

func policyBody(t *testing.T, proj *fixture.Project, approver *harness.Principal, config autoApprovalConfig) api.CreateSecretApprovalPolicyJSONRequestBody {
	t.Helper()
	body := api.CreateSecretApprovalPolicyJSONRequestBody{
		ProjectId:   proj.ID,
		Environment: new("dev"),
		SecretPath:  "/",
		Approvers:   approverItems(t, []policyMember{userMember(approver)}),
	}
	withAutoApproval(t, config)(&body)
	return body
}

func newPamFolder(t *testing.T, tn *harness.Tenant) uuid.UUID {
	t.Helper()
	res, err := tn.Admin.API.CreatePamFolderWithResponse(t.Context(), api.CreatePamFolderJSONRequestBody{Name: "folder-" + id.Short()})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating a PAM folder returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Folder.Id
}

// ticketChecksIn lists the checks a catalog offers on a Jira connection's submitted ticket.
func ticketChecksIn(t *testing.T, catalog []byte) []string {
	t.Helper()
	var out struct {
		Connections []struct {
			App      string `json:"app"`
			Subjects []struct {
				ID          string `json:"id"`
				Constraints []struct {
					ID string `json:"id"`
				} `json:"constraints"`
			} `json:"subjects"`
		} `json:"connections"`
	}
	require.NoErrorf(t, json.Unmarshal(catalog, &out), "reading the catalog: %s", catalog)
	var checks []string
	for _, conn := range out.Connections {
		if conn.App != "jira" {
			continue
		}
		for _, subject := range conn.Subjects {
			if subject.ID != "submitted-ticket" {
				continue
			}
			for _, constraint := range subject.Constraints {
				checks = append(checks, constraint.ID)
			}
		}
	}
	return checks
}
