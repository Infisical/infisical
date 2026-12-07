package approvals_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/anthropic"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestSecretApprovalPolicy_AutoApproval(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should save every condition secret change policies accept", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		trusted := proj.NewUser(t, fixture.WithPrincipalName("trusted"))
		oncall := fixture.NewGroup(t, tn)
		proj.GrantGroup(t, oncall)
		jira := fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
		incidentIo := fixture.NewAppConnection(t, tn, fixture.IncidentIoAPIKeyAppConnection)
		config := autoApprovalConfig{
			Inputs: []autoApprovalInput{ticketInput(jira)},
			Rules: []autoApprovalRule{
				jiraTicketRule(jira),
				onCallRule(incidentIo),
				trustedRequesterRule("user:"+trusted.ID.String(), "group:"+oncall.ID.String()),
			},
		}

		// Action
		policyID := newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, config))

		// Assert
		require.Equal(t, config, autoApprovalOf(t, proj, policyID))
	})

	t.Run("should save an AI check with its instructions and context connections", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		enableOrgAi(t, tn)
		jira := fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
		prompt := "Approve only changes that a linked Jira ticket in OPS describes."

		// Action
		policyID := newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{},
			Rules:  []autoApprovalRule{aiRule("  "+prompt+"  ", jira)},
		}))

		// Assert
		require.Equal(t, autoApprovalConfig{Inputs: []autoApprovalInput{}, Rules: []autoApprovalRule{aiRule(prompt, jira)}},
			autoApprovalOf(t, proj, policyID))
	})

	t.Run("should refuse an AI check and create no policy when the organization has no AI model", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		body := api.CreateSecretApprovalPolicyJSONRequestBody{
			ProjectId:   proj.ID,
			Environment: new("dev"),
			SecretPath:  "/",
			Approvers:   approverItems(t, []policyMember{userMember(reviewer)}),
		}
		withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{},
			Rules:  []autoApprovalRule{aiRule("Approve routine rotations.")},
		})(&body)

		// Action
		res, err := tn.Admin.API.CreateSecretApprovalPolicyWithResponse(t.Context(), body)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t,
			"AI is turned off for this organization, so rules with an AI check can't be saved. Remove the AI checks, or ask an organization admin to set up AI features under Organization Settings > General.",
			res.JSON400.Message)
		require.Nil(t, policyAt(t, proj, "dev", "/"))
	})
}

func TestSecretApprovalPolicy_UpdateAutoApproval(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should replace the inputs and rules with exactly the ones the update sends", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		jira := fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
		incidentIo := fixture.NewAppConnection(t, tn, fixture.IncidentIoAPIKeyAppConnection)
		policyID := newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, autoApprovalConfig{
			Inputs: []autoApprovalInput{ticketInput(jira)},
			Rules:  []autoApprovalRule{jiraTicketRule(jira), trustedRequesterRule("user:" + reviewer.ID.String())},
		}))
		replacement := autoApprovalConfig{Inputs: []autoApprovalInput{}, Rules: []autoApprovalRule{onCallRule(incidentIo)}}

		// Action
		res := updateAutoApproval(t, proj, policyID, reviewer, &replacement)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "update returned %s", apierr.Body(res.Body))
		require.Equal(t, replacement, autoApprovalOf(t, proj, policyID))
	})

	t.Run("should keep the inputs and rules when the update leaves autoApproval out", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := fixture.NewProject(t, tn, fixture.WithProjectType("secret-manager"))
		reviewer := proj.NewUser(t, fixture.WithPrincipalName("reviewer"))
		jira := fixture.NewAppConnection(t, tn, fixture.JiraAPITokenAppConnection)
		config := autoApprovalConfig{
			Inputs: []autoApprovalInput{ticketInput(jira)},
			Rules:  []autoApprovalRule{jiraTicketRule(jira)},
		}
		policyID := newPolicy(t, proj, []policyMember{userMember(reviewer)}, withAutoApproval(t, config))

		// Action
		res := updateAutoApproval(t, proj, policyID, reviewer, nil)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "update returned %s", apierr.Body(res.Body))
		require.Equal(t, config, autoApprovalOf(t, proj, policyID))
	})
}

// autoApprovalConfig is a policy's autoApproval as it is sent and, without the ids the
// server adds, as it is read back.
type autoApprovalConfig struct {
	Inputs []autoApprovalInput `json:"inputs"`
	Rules  []autoApprovalRule  `json:"rules"`
}

type autoApprovalInput struct {
	ConnectionID uuid.UUID `json:"connectionId"`
	Subject      string    `json:"subject"`
}

type autoApprovalRule struct {
	Name       string                  `json:"name"`
	Conditions []autoApprovalCondition `json:"conditions"`
}

type autoApprovalCondition struct {
	ConnectionID         *uuid.UUID  `json:"connectionId,omitempty"`
	Subject              string      `json:"subject"`
	Constraint           string      `json:"constraint"`
	Values               []string    `json:"values"`
	Prompt               *string     `json:"prompt,omitempty"`
	ContextConnectionIDs []uuid.UUID `json:"contextConnectionIds,omitempty"`
}

// ticketInput asks requesters for the Jira ticket behind their change.
func ticketInput(jira *fixture.AppConnection) autoApprovalInput {
	return autoApprovalInput{ConnectionID: jira.ID, Subject: "submitted-ticket"}
}

// jiraTicketRule uses every check on the submitted ticket.
func jiraTicketRule(jira *fixture.AppConnection) autoApprovalRule {
	ticket := func(constraint string, values ...string) autoApprovalCondition {
		return autoApprovalCondition{ConnectionID: &jira.ID, Subject: "submitted-ticket", Constraint: constraint, Values: append([]string{}, values...)}
	}
	return autoApprovalRule{Name: "jira ticket", Conditions: []autoApprovalCondition{
		ticket("assigned-to-requester"),
		ticket("approved"),
		ticket("status", "Done"),
		ticket("project", "OPS"),
		ticket("type", "Change"),
		ticket("label", "prod"),
		ticket("not-used-before"),
	}}
}

// The server only treats a 26-character ULID as a schedule ID; anything else is matched as a schedule name.
const (
	primaryScheduleID   = "01HSCHEDULEPRIMARY00000000"
	secondaryScheduleID = "01HSCHEDULESECONDARY000000"
)

func onCallRule(incidentIo *fixture.AppConnection) autoApprovalRule {
	return autoApprovalRule{Name: "on call", Conditions: []autoApprovalCondition{{
		ConnectionID: &incidentIo.ID,
		Subject:      "requester",
		Constraint:   "on-call",
		Values:       []string{primaryScheduleID, secondaryScheduleID},
	}}}
}

// trustedRequesterRule approves requesters named as user:<id> or group:<id>.
func trustedRequesterRule(values ...string) autoApprovalRule {
	return autoApprovalRule{Name: "trusted requester", Conditions: []autoApprovalCondition{{
		Subject:    "requester",
		Constraint: "is-one-of",
		Values:     values,
	}}}
}

func aiRule(prompt string, context ...*fixture.AppConnection) autoApprovalRule {
	ids := make([]uuid.UUID, len(context))
	for i, conn := range context {
		ids[i] = conn.ID
	}
	return autoApprovalRule{Name: "ai review", Conditions: []autoApprovalCondition{{
		Subject:              "ai",
		Constraint:           "approves",
		Values:               []string{},
		Prompt:               &prompt,
		ContextConnectionIDs: ids,
	}}}
}

// withAutoApproval sets a create body's autoApproval. It goes through JSON because the
// generated field is an anonymous struct.
func withAutoApproval(t *testing.T, config autoApprovalConfig) policyConfig {
	t.Helper()
	raw, err := json.Marshal(config)
	require.NoError(t, err)
	return func(b *api.CreateSecretApprovalPolicyJSONRequestBody) {
		require.NoError(t, json.Unmarshal(raw, &b.AutoApproval))
	}
}

// updateAutoApproval updates a policy, keeping approver as its approver and sending
// config as its autoApproval, or leaving autoApproval out when config is nil.
func updateAutoApproval(t *testing.T, proj *fixture.Project, policyID uuid.UUID, approver *harness.Principal, config *autoApprovalConfig) *api.UpdateSecretApprovalPolicyResponse {
	t.Helper()
	body := api.UpdateSecretApprovalPolicyJSONRequestBody{
		Name:      new("renamed"),
		Approvers: updateApproverItems(t, []policyMember{userMember(approver)}),
	}
	if config != nil {
		raw, err := json.Marshal(config)
		require.NoError(t, err)
		require.NoError(t, json.Unmarshal(raw, &body.AutoApproval))
	}
	res, err := proj.Tenant().Admin.API.UpdateSecretApprovalPolicyWithResponse(t.Context(), policyID.String(), body)
	require.NoError(t, err)
	return res
}

// autoApprovalOf reads a policy's autoApproval back. A condition with no context
// connections reads back as nil, the way one is sent.
func autoApprovalOf(t *testing.T, proj *fixture.Project, policyID uuid.UUID) autoApprovalConfig {
	t.Helper()
	res, err := proj.Tenant().Admin.API.GetSecretApprovalPolicyWithResponse(t.Context(), policyID.String())
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reading policy %s returned %s", policyID, apierr.Body(res.Body))

	var out struct {
		Approval struct {
			AutoApproval autoApprovalConfig `json:"autoApproval"`
		} `json:"approval"`
	}
	require.NoErrorf(t, json.Unmarshal(res.Body, &out), "reading the policy: %s", res.Body)
	config := out.Approval.AutoApproval
	for _, rule := range config.Rules {
		for i := range rule.Conditions {
			if len(rule.Conditions[i].ContextConnectionIDs) == 0 {
				rule.Conditions[i].ContextConnectionIDs = nil
			}
		}
	}
	return config
}

// enableOrgAi turns on AI features for the tenant's organization, through an Anthropic
// connection and the model the fake serves by default.
func enableOrgAi(t *testing.T, tn *harness.Tenant) {
	t.Helper()
	conn := fixture.NewAppConnection(t, tn, fixture.AnthropicAPIKeyAppConnection)
	res, err := tn.Admin.API.UpdateOrganizationAiConfigWithResponse(t.Context(), api.UpdateOrganizationAiConfigJSONRequestBody{
		ConnectionId: &conn.ID,
		Model:        new(anthropic.DefaultModel.ID),
	})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "setting the AI model returned %s", apierr.Body(res.Body))
}
