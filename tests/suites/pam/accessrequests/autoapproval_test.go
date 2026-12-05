package accessrequests_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// requesterRule auto-approves a request whose requester is one of the given users or groups, as "user:<id>" or "group:<id>".
func requesterRule(values ...string) map[string]any {
	return map[string]any{"inputs": []any{}, "rules": []map[string]any{{
		"name":       "rule-" + id.Short(),
		"conditions": []map[string]any{{"subject": "requester", "constraint": "is-one-of", "values": values}},
	}}}
}

// autoApprovable is a template that requires approval and lets auto-approval rules grant it.
func autoApprovable() gatedOption {
	return withPolicies(map[string]any{"requires-approval": true, "allow-auto-approval": true})
}

func autoApprovedPolicy(g gated, rule map[string]any, steps ...[]uuid.UUID) map[string]any {
	body := policyBody(g.folder, "policy-"+id.Short(), "2h", steps...)
	body["autoApproval"] = rule
	return body
}

func TestPamAccessAutoApproval_Rules(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should approve and grant a request at once when a rule names the requester", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration(), autoApprovable())
		mustCreatePolicy(t, tn.Admin, autoApprovedPolicy(g, requesterRule("user:"+g.requester.ID.String()), []uuid.UUID{g.approver.ID}))

		// Action
		requestID := g.request(t, g.requester, "1h")

		// Assert
		got := approvalRequest(t, tn.Admin, requestID).JSON200.Request
		require.Equal(t, statusApproved, got.Status)
		require.NotNil(t, got.AutoApproval)
		require.NotNil(t, got.AutoApproval.ApprovedByRuleId)
		require.Equal(t, "active", g.grantFor(t, requestID).Status)
	})

	t.Run("should approve a request when a rule names a group the requester belongs to", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration(), autoApprovable())
		group := fixture.NewGroup(t, tn)
		group.AddUser(t, g.requester)
		joined, err := tn.Admin.API.AddPamProductGroupMemberWithResponse(t.Context(), group.ID,
			api.AddPamProductGroupMemberJSONRequestBody{Role: api.AddPamProductGroupMemberJSONBodyRoleMember})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, joined.StatusCode(), "adding the group to PAM: %s", apierr.Body(joined.Body))
		mustCreatePolicy(t, tn.Admin, autoApprovedPolicy(g, requesterRule("group:"+group.ID.String()), []uuid.UUID{g.approver.ID}))

		// Action
		requestID := g.request(t, g.requester, "1h")

		// Assert
		require.Equal(t, statusApproved, g.status(t, requestID))
		require.Equal(t, "active", g.grantFor(t, requestID).Status)
	})

	t.Run("should leave the request pending for the approvers with the rule's reason when no rule names the requester", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration(), autoApprovable())
		mustCreatePolicy(t, tn.Admin, autoApprovedPolicy(g, requesterRule("user:"+g.approver.ID.String()), []uuid.UUID{g.approver.ID}))

		// Action
		requestID := g.request(t, g.requester, "1h")

		// Assert
		got := approvalRequest(t, tn.Admin, requestID).JSON200.Request
		require.Equal(t, statusPending, got.Status)
		require.Nil(t, got.AutoApproval.ApprovedByRuleId)
		require.Len(t, got.AutoApproval.Rules, 1)
		rule := got.AutoApproval.Rules[0]
		require.False(t, rule.Passed)
		require.Contains(t, *rule.Conditions[0].Reason, "The requester isn't")
		require.Empty(t, g.grants(t))
	})

	t.Run("should grant a request when the only approval path is a rule that names the requester", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration(), autoApprovable())
		mustCreatePolicy(t, tn.Admin, autoApprovedPolicy(g, requesterRule("user:"+g.requester.ID.String())))

		// Action
		requestID := g.request(t, g.requester, "1h")

		// Assert
		require.Equal(t, statusApproved, g.status(t, requestID))
	})

	t.Run("should refuse and record no request when the policy has no approvers and no rule names the requester", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration(), autoApprovable())
		mustCreatePolicy(t, tn.Admin, autoApprovedPolicy(g, requesterRule("user:"+g.approver.ID.String())))

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h", "reason": "investigating an incident"})

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "body: %s", apierr.Body(res.Body))
		require.Contains(t, apierr.Message(res.Body), "Request rejected because it didn't pass an auto-approval rule. There are no approvers to review it.")
		require.Zero(t, requestCount(t, tn, g.folder))
		require.Empty(t, g.grants(t))
	})
}

func TestPamAccessAutoApproval_TemplateOptIn(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should leave a request for the approvers when its template does not allow auto-approval, even if a rule names the requester", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		mustCreatePolicy(t, tn.Admin, autoApprovedPolicy(g, requesterRule("user:"+g.requester.ID.String()), []uuid.UUID{g.approver.ID}))

		// Action
		requestID := g.request(t, g.requester, "1h")

		// Assert
		require.Equal(t, statusPending, g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should refuse every request when the folder's only approval path is rules and the template does not allow auto-approval", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		mustCreatePolicy(t, tn.Admin, autoApprovedPolicy(g, requesterRule("user:"+g.requester.ID.String())))

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h", "reason": "investigating an incident"})

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "body: %s", apierr.Body(res.Body))
		require.Equal(t, "Access to this account can't be requested. Its folder has no approvers. Its template also doesn't allow auto-approval. Ask an admin to add approvers to the folder or turn on Allow Auto-Approval in the template.", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})
}

func TestPamAccessAutoApproval_Catalog(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list the services a folder's rules can check, with no connections when the organization has none", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())

		// Action
		res, err := tn.Admin.API.GetPamAccessAutoApprovalCatalogWithResponse(t.Context(), &api.GetPamAccessAutoApprovalCatalogParams{
			Scope: api.GetPamAccessAutoApprovalCatalogParamsScopePamFolder, Id: g.folder.ID.String(),
		})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "reading the catalog returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		apps := []string{}
		for _, app := range res.JSON200.Apps {
			apps = append(apps, string(app))
		}
		require.Subset(t, apps, []string{"jira", "linear", "incident-io"})
		require.Empty(t, res.JSON200.Connections)
	})

	t.Run("should refuse a folder connector the catalog", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())

		// Action
		res, err := g.requester.API.GetPamAccessAutoApprovalCatalogWithResponse(t.Context(), &api.GetPamAccessAutoApprovalCatalogParams{
			Scope: api.GetPamAccessAutoApprovalCatalogParamsScopePamFolder, Id: g.folder.ID.String(),
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "body: %s", apierr.Body(res.Body))
	})

	t.Run("should answer not found for options from a connection that does not exist", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())

		// Action
		res, err := tn.Admin.API.ListPamAccessAutoApprovalOptionsWithResponse(t.Context(), &api.ListPamAccessAutoApprovalOptionsParams{
			Scope: api.ListPamAccessAutoApprovalOptionsParamsScopePamFolder, Id: g.folder.ID.String(),
			ConnectionId: uuid.New(), Subject: "issue", Constraint: "is-one-of",
		})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusNotFound, res.StatusCode(), "body: %s", apierr.Body(res.Body))
	})
}

func TestPamAccessAutoApproval_SecretChangeOnlyChecks(t *testing.T) {
	t.Parallel()
	h := harness.From(t)
	timingChecks := []string{"created-after-change", "created-before-change"}

	t.Run("should not offer the ticket timing checks that only secret change policies can use", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
		folder := pam.NewFolder(t, tn)

		// Action
		res, err := tn.Admin.API.GetPamAccessAutoApprovalCatalogWithResponse(t.Context(), &api.GetPamAccessAutoApprovalCatalogParams{
			Scope: api.GetPamAccessAutoApprovalCatalogParamsScopePamFolder, Id: folder.ID.String(),
		})

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "reading the catalog returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		checks := []string{}
		for _, conn := range res.JSON200.Connections {
			for _, subject := range conn.Subjects {
				if conn.App != "jira" || subject.Id != "submitted-ticket" {
					continue
				}
				for _, constraint := range subject.Constraints {
					checks = append(checks, constraint.Id)
				}
			}
		}
		require.Contains(t, checks, "status")
		for _, check := range timingChecks {
			require.NotContains(t, checks, check)
		}
	})

	t.Run("should refuse a policy that uses a ticket timing check or names a machine identity", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		jira := fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
		folder := pam.NewFolder(t, tn)
		identity := tn.NewMachineIdentity(t)
		ticket := map[string]any{"connectionId": jira.ID, "subject": "submitted-ticket"}
		cases := []struct {
			rule    map[string]any
			message string
		}{
			{
				map[string]any{"inputs": []any{ticket}, "rules": []map[string]any{{
					"name":       "rule-" + id.Short(),
					"conditions": []map[string]any{{"connectionId": jira.ID, "subject": "submitted-ticket", "constraint": "created-after-change", "values": []string{}}},
				}}},
				"'Jira ticket was created after the secret change' from Jira can't be used for auto-approval on this type of policy",
			},
			{
				requesterRule("identity:" + identity.ID.String()),
				fmt.Sprintf("'Requester is' takes users as 'user:<id>' and groups as 'group:<id>', and 'identity:%s' is neither", identity.ID),
			},
		}

		for _, c := range cases {
			body := policyBody(folder, "policy-"+id.Short(), "1h", []uuid.UUID{tn.Admin.ID})
			body["autoApproval"] = c.rule

			// Action
			res := createPolicy(t, tn.Admin, body)

			// Assert
			require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "body: %s", apierr.Body(res.Body))
			require.Contains(t, apierr.Message(res.Body), c.message)
		}
	})
}

func TestPamAccess_CheckPolicyMatch(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	check := func(t *testing.T, p *harness.Principal, g gated) *api.CheckPamAccessPolicyMatchResponse {
		t.Helper()
		project, err := p.API.GetPamProjectWithResponse(t.Context())
		require.NoError(t, err)
		require.NotNilf(t, project.JSON200, "reading the PAM project returned %d: %s", project.StatusCode(), apierr.Body(project.Body))
		res, err := p.API.CheckPamAccessPolicyMatchWithBodyWithResponse(t.Context(), "application/json", pam.JSONBody(t, map[string]any{
			"projectId": project.JSON200.ProjectId, "inputs": map[string]any{"folderId": g.folder.ID, "accountId": g.account.ID},
		}))
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "checking the policy match returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		return res
	}

	t.Run("should say an account under a policy needs approval and report the policy's longest duration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		mustCreatePolicy(t, tn.Admin, policyBody(g.folder, "policy-"+id.Short(), "2h", []uuid.UUID{g.approver.ID}))

		// Action
		got := check(t, g.requester, g).JSON200

		// Assert
		require.True(t, got.RequiresApproval)
		require.False(t, got.HasActiveGrant)
		require.Equal(t, "2h", got.Constraints.AccessDuration.Max)
	})

	t.Run("should report an active grant and no approval needed once the requester's request is approved", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		mustCreatePolicy(t, tn.Admin, policyBody(g.folder, "policy-"+id.Short(), "2h", []uuid.UUID{g.approver.ID}))
		mustApprove(t, g.approver, g.request(t, g.requester, "1h"))

		// Action
		got := check(t, g.requester, g).JSON200

		// Assert
		require.False(t, got.RequiresApproval)
		require.True(t, got.HasActiveGrant)
	})

	t.Run("should say no approval is needed when no policy covers the account", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())

		// Action
		got := check(t, g.requester, g).JSON200

		// Assert
		require.False(t, got.RequiresApproval)
		require.False(t, got.HasActiveGrant)
	})
}
