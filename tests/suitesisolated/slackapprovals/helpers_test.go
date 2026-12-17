package slackapprovals_test

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/slack"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/harness/infisical"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// dmFolder is a PAM folder whose approver gets a Slack DM with Approve and Deny buttons
// for each new access request.
type dmFolder struct {
	tn        *harness.Tenant
	ws        *slack.ControlPlane
	account   pam.Account
	requester *harness.Principal
	approver  *harness.Principal
	// approverSlackID is the approver's account in the workspace; strangerSlackID is a
	// member of the same workspace who is not an approver.
	approverSlackID, strangerSlackID string
}

func newDMFolder(t *testing.T, h *harness.Stack) dmFolder {
	t.Helper()
	tn := h.NewTenant(t)
	gw := pam.NewOfflineGateway(t, tn)
	target := fixture.OpenPostgresTarget(t, tn)
	folder := pam.NewFolder(t, tn)
	tmpl := pam.NewTemplate(t, tn, gw, pam.WithPolicies(map[string]any{"requires-approval": true}))
	f := dmFolder{
		tn:              tn,
		account:         pam.NewAccount(t, tn, target, folder, tmpl),
		requester:       pam.NewFolderUser(t, tn, folder, api.AddPamFolderUserMemberJSONBodyRoleConnector),
		approver:        pam.NewFolderUser(t, tn, folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin),
		approverSlackID: "U" + strings.ToUpper(id.Hex(8)),
		strangerSlackID: "U" + strings.ToUpper(id.Hex(8)),
	}
	f.ws = slack.NewWorkspace(t, fixture.FakenetAdmin(t, tn), slack.WithDirectMessageScopes(), slack.WithUsers(
		slack.User{ID: f.approverSlackID, Email: f.approver.Email, EmailConfirmed: true},
		slack.User{ID: f.strangerSlackID, Email: tn.Email("stranger"), EmailConfirmed: true},
	))
	integrationID := installSlack(t, tn, f.ws)
	res, err := tn.Admin.API.UpdatePamFolderApprovalConfigurationWithBodyWithResponse(t.Context(), folder.ID, "application/json", pam.JSONBody(t, map[string]any{
		"steps":          []map[string]any{{"approvers": []map[string]any{{"type": "user", "id": f.approver.ID}}}},
		"slackApprovers": map[string]any{"workflowIntegrationId": integrationID, "allowDecisions": true},
	}))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "configuring approvals: %s", apierr.Body(res.Body))
	return f
}

// installSlack installs the workspace into the tenant the way an admin does through
// Slack's consent page, and returns the integration's id.
func installSlack(t *testing.T, tn *harness.Tenant, ws *slack.ControlPlane) uuid.UUID {
	t.Helper()
	slug := "approvals-" + id.Short()
	install, err := tn.Admin.API.GetSlackInstallUrlWithResponse(t.Context(), &api.GetSlackInstallUrlParams{Slug: slug})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, install.StatusCode(), "getting the install URL: %s", apierr.Body(install.Body))
	u, err := url.Parse(string(install.Body))
	require.NoError(t, err)
	state := u.Query().Get("state")
	res, err := tn.Anonymous(t, infisical.NoRedirects()).HandleSlackOAuthCallbackWithResponse(t.Context(),
		&api.HandleSlackOAuthCallbackParams{Code: &ws.Code, State: &state})
	require.NoError(t, err)
	require.Equalf(t, http.StatusFound, res.StatusCode(), "installing Slack: %s", apierr.Body(res.Body))
	created := fixture.WorkflowIntegrationBySlug(t, tn, slug)
	require.NotNilf(t, created, "no integration named %s after the install", slug)
	return uuid.MustParse(created.ID)
}

// dm is the approval DM the approver received.
type dm struct {
	channel, ts string
	// messageID is the value both decision buttons carry.
	messageID string
}

// requestAccess opens an access request as the requester and waits for the approver's DM.
func (f dmFolder) requestAccess(t *testing.T) (uuid.UUID, dm) {
	t.Helper()
	requestID := pam.RequestAccess(t, f.requester, f.account, "investigating an incident")
	posted := f.ws.ExpectEvent[slack.MessagePosted](t, func(e slack.MessagePosted) bool { return strings.HasPrefix(e.Channel, "D") })
	var msg *slack.Message
	for _, m := range f.ws.MessagesIn(t, posted.Channel) {
		if m.Ts == posted.Ts {
			msg = &m
		}
	}
	require.NotNil(t, msg)
	return requestID, dm{channel: posted.Channel, ts: posted.Ts, messageID: buttonValue(t, *msg, "approval_approve")}
}

// buttonValue finds the button with actionID anywhere in the message's blocks or its
// attachments' blocks.
func buttonValue(t *testing.T, msg slack.Message, actionID string) string {
	t.Helper()
	type block struct {
		Elements []struct {
			ActionID string `json:"action_id"`
			Value    string `json:"value"`
		} `json:"elements"`
	}
	var blocks []block
	if len(msg.Blocks) > 0 {
		require.NoError(t, json.Unmarshal(msg.Blocks, &blocks))
	}
	if len(msg.Attachments) > 0 {
		var attachments []struct {
			Blocks []block `json:"blocks"`
		}
		require.NoError(t, json.Unmarshal(msg.Attachments, &attachments))
		for _, a := range attachments {
			blocks = append(blocks, a.Blocks...)
		}
	}
	for _, b := range blocks {
		for _, e := range b.Elements {
			if e.ActionID == actionID {
				return e.Value
			}
		}
	}
	require.Failf(t, "no button", "no %s button in the DM: %s %s", actionID, msg.Blocks, msg.Attachments)
	return ""
}

// click posts a button click to the interactions route as Slack does, signed with the
// instance's signing secret.
func (f dmFolder) click(t *testing.T, slackUserID, actionID, messageID string) string {
	t.Helper()
	trigger := id.Short() + "." + id.Short()
	f.interact(t, map[string]any{
		"type":       "block_actions",
		"user":       map[string]any{"id": slackUserID},
		"team":       map[string]any{"id": f.ws.State(t).Team.ID},
		"trigger_id": trigger,
		"actions":    []map[string]any{{"action_id": actionID, "value": messageID}},
	})
	return trigger
}

// submitDeny submits the deny dialog with a reason.
func (f dmFolder) submitDeny(t *testing.T, slackUserID, messageID, reason string) {
	t.Helper()
	f.interact(t, map[string]any{
		"type": "view_submission",
		"user": map[string]any{"id": slackUserID},
		"team": map[string]any{"id": f.ws.State(t).Team.ID},
		"view": map[string]any{
			"callback_id":      "approval_deny",
			"private_metadata": messageID,
			"state":            map[string]any{"values": map[string]any{"reason": map[string]any{"value": map[string]any{"value": reason}}}},
		},
	})
}

func (f dmFolder) interact(t *testing.T, payload map[string]any) {
	t.Helper()
	in, err := slack.NewInteraction(slack.SigningSecret, payload)
	require.NoError(t, err)
	res, err := f.tn.Anonymous(t).HandleSlackInteractionWithBodyWithResponse(t.Context(),
		&api.HandleSlackInteractionParams{XSlackRequestTimestamp: &in.Timestamp, XSlackSignature: &in.Signature},
		"application/x-www-form-urlencoded", strings.NewReader(in.Body))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "posting the interaction: %s", apierr.Body(res.Body))
}

func (f dmFolder) request(t *testing.T, requestID uuid.UUID) *api.GetPamAccessApprovalRequestResponse {
	t.Helper()
	res, err := f.tn.Admin.API.GetPamAccessApprovalRequestWithResponse(t.Context(), requestID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the request returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}
