package slackapprovals_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/slack"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// dmFolder is a PAM folder whose approver gets a Slack DM for each new access request.
type dmFolder struct {
	tn        *harness.Tenant
	ws        *slack.ControlPlane
	account   pam.Account
	requester *harness.Principal
	approver  *harness.Principal
	// strangerSlackID is a workspace member who isn't an approver.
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
	integrationID := fixture.InstallSlack(t, tn, "approvals-"+id.Short(), f.ws.Code)
	res, err := tn.Admin.API.UpdatePamFolderApprovalConfigurationWithBodyWithResponse(t.Context(), folder.ID, "application/json", pam.JSONBody(t, map[string]any{
		"steps":          []map[string]any{{"approvers": []map[string]any{{"type": "user", "id": f.approver.ID}}}},
		"slackApprovers": map[string]any{"workflowIntegrationId": integrationID, "allowDecisions": true},
	}))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "configuring approvals: %s", apierr.Body(res.Body))
	return f
}

type dm struct {
	channel, ts string
	// messageID is the value both decision buttons carry.
	messageID string
}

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
	sent := dm{channel: posted.Channel, ts: posted.Ts, messageID: buttonValue(t, *msg, "approval_approve")}
	f.waitDMStored(t, sent.messageID)
	return requestID, sent
}

// waitDMStored: Infisical stores the DM only after Slack accepts the post, so an early
// click gets ignored. Opening the deny dialog is harmless, so click Deny until it opens.
func (f dmFolder) waitDMStored(t *testing.T, messageID string) {
	t.Helper()
	forThisDM := func(e slack.ModalOpened) bool { return e.PrivateMetadata == messageID }
	for range 20 {
		f.click(t, f.approverSlackID, "approval_deny", messageID)
		if _, ok := f.ws.AwaitEvent[slack.ModalOpened](t, forThisDM, fakenet.Within(500*time.Millisecond)); ok {
			return
		}
	}
	require.Fail(t, "the approver's DM was never stored", "no deny dialog opened for message %s", messageID)
}

// buttonValue looks in both the message's blocks and its attachments' blocks.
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

// click posts a button click as the approver's Slack would and returns its trigger id.
func (f dmFolder) click(t *testing.T, slackUserID, actionID, messageID string) string {
	t.Helper()
	trigger := id.Short() + "." + id.Short()
	f.interact(t, f.blockAction(t, slackUserID, actionID, messageID, trigger))
	return trigger
}

func (f dmFolder) blockAction(t *testing.T, slackUserID, actionID, messageID, trigger string) map[string]any {
	t.Helper()
	return map[string]any{
		"type":       "block_actions",
		"user":       map[string]any{"id": slackUserID},
		"team":       map[string]any{"id": f.ws.State(t).Team.ID},
		"trigger_id": trigger,
		"actions":    []map[string]any{{"action_id": actionID, "value": messageID}},
	}
}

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
	res := f.post(t, slack.SigningSecret, payload)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "posting the interaction: %s", apierr.Body(res.Body))
}

// post sends payload to the interactions route signed with secret, as Slack does.
func (f dmFolder) post(t *testing.T, secret string, payload map[string]any) *api.HandleSlackInteractionResponse {
	t.Helper()
	in, err := slack.NewInteraction(secret, payload)
	require.NoError(t, err)
	res, err := f.tn.Anonymous(t).HandleSlackInteractionWithBodyWithResponse(t.Context(),
		&api.HandleSlackInteractionParams{XSlackRequestTimestamp: &in.Timestamp, XSlackSignature: &in.Signature},
		"application/x-www-form-urlencoded", strings.NewReader(in.Body))
	require.NoError(t, err)
	return res
}

func (f dmFolder) request(t *testing.T, requestID uuid.UUID) *api.GetPamAccessApprovalRequestResponse {
	t.Helper()
	res, err := f.tn.Admin.API.GetPamAccessApprovalRequestWithResponse(t.Context(), requestID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the request returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res
}

func (f dmFolder) waitDecided(t *testing.T, requestID uuid.UUID) string {
	t.Helper()
	var status string
	wait.Until(t, "the request to be decided", func() bool {
		status = f.request(t, requestID).JSON200.Request.Status
		return status != "pending"
	})
	return status
}
