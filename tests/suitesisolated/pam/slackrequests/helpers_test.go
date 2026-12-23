package slackrequests_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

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

const (
	signingSecret = "harness-slack-signing-secret"
	command       = "/infisical"
)

// enableCommands gives the instance's Slack app a signing secret and turns slash commands on or off.
func enableCommands(t *testing.T, h *harness.Stack, on bool) {
	t.Helper()
	// WithoutCancel: this also runs from t.Cleanup, after the test's context is cancelled.
	res, err := h.InstanceAdmin(t).API.UpdateAdminConfigWithResponse(context.WithoutCancel(t.Context()), api.UpdateAdminConfigJSONRequestBody{
		SlackSigningSecret:   new(signingSecret),
		SlackCommandsEnabled: new(on),
	})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "updating the instance's Slack settings: %s", apierr.Body(res.Body))
}

// workspace is a Slack workspace installed into a tenant, answering /infisical when commandsOn.
type workspace struct {
	tn            *harness.Tenant
	ws            *slack.ControlPlane
	integrationID uuid.UUID
	teamID        string
}

func installWorkspace(t *testing.T, tn *harness.Tenant, teamID string, commandsOn bool) workspace {
	t.Helper()
	ws := slack.NewWorkspace(t, fixture.FakenetAdmin(t, tn), slack.WithTeam(teamID, "Acme "+id.Short()))
	return installInto(t, tn, ws, teamID, commandsOn)
}

// share installs the same Slack workspace into another tenant, with slash commands on there too.
func (w workspace) share(t *testing.T, tn *harness.Tenant) workspace {
	t.Helper()
	w.ws.Seed(t, slack.WithMoreInstalls(1))
	return installInto(t, tn, w.ws, w.teamID, true)
}

func installInto(t *testing.T, tn *harness.Tenant, ws *slack.ControlPlane, teamID string, commandsOn bool) workspace {
	t.Helper()
	slug := "slack-" + id.Short()
	installURL, err := tn.Admin.API.GetSlackInstallUrlWithResponse(t.Context(), &api.GetSlackInstallUrlParams{Slug: slug})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, installURL.StatusCode(), "asking for the install URL: %s", apierr.Body(installURL.Body))
	u, err := url.Parse(string(installURL.Body))
	require.NoError(t, err)
	state := u.Query().Get("state")
	back, err := tn.Anonymous(t, infisical.NoRedirects()).HandleSlackOAuthCallbackWithResponse(t.Context(),
		&api.HandleSlackOAuthCallbackParams{Code: &ws.Code, State: &state})
	require.NoError(t, err)
	require.Equalf(t, http.StatusFound, back.StatusCode(), "installing Slack: %s", apierr.Body(back.Body))
	created := fixture.WorkflowIntegrationBySlug(t, tn, slug)
	require.NotNil(t, created)
	w := workspace{tn: tn, ws: ws, integrationID: uuid.MustParse(created.ID), teamID: teamID}
	if commandsOn {
		res := w.setCommands(t, true)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "turning on slash commands: %s", apierr.Body(res.Body))
	}
	return w
}

func newTeamID() string { return "T" + strings.ToUpper(id.Hex(6)) }

func (w workspace) setCommands(t *testing.T, on bool) *api.UpdateSlackIntegrationResponse {
	t.Helper()
	res, err := w.tn.Admin.API.UpdateSlackIntegrationWithResponse(t.Context(), w.integrationID,
		api.UpdateSlackIntegrationJSONRequestBody{SlashCommandsEnabled: new(on)})
	require.NoError(t, err)
	return res
}

// slackUser adds a member to the workspace with the given email and returns their Slack id.
func (w workspace) slackUser(t *testing.T, email string) string {
	t.Helper()
	userID := "U" + strings.ToUpper(id.Hex(6))
	w.ws.Seed(t, slack.WithUsers(slack.User{ID: userID, Email: email}))
	return userID
}

func signedHeaders(body string, signature *string) (string, *string) {
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	if signature == nil {
		mac := hmac.New(sha256.New, []byte(signingSecret))
		mac.Write([]byte("v0:" + ts + ":" + body))
		s := "v0=" + hex.EncodeToString(mac.Sum(nil))
		signature = &s
	}
	return ts, signature
}

// runCommand sends /infisical <text> as Slack would for slackUserID, returning the trigger it carried.
func (w workspace) runCommand(t *testing.T, slackUserID, text string) (*api.ReceiveSlackCommandResponse, string) {
	t.Helper()
	trigger := id.Nonce()
	form := url.Values{
		"command": {command}, "text": {text}, "team_id": {w.teamID}, "user_id": {slackUserID},
		"trigger_id": {trigger}, "api_app_id": {w.ws.State(t).AppID},
	}
	return w.postCommand(t, form.Encode(), nil), trigger
}

func (w workspace) postCommand(t *testing.T, body string, signature *string) *api.ReceiveSlackCommandResponse {
	t.Helper()
	ts, sig := signedHeaders(body, signature)
	res, err := w.tn.Anonymous(t).ReceiveSlackCommandWithBodyWithResponse(t.Context(),
		&api.ReceiveSlackCommandParams{XSlackRequestTimestamp: &ts, XSlackSignature: sig},
		"application/x-www-form-urlencoded", strings.NewReader(body))
	require.NoError(t, err)
	return res
}

// interact sends an interaction payload as Slack would and returns Infisical's answer.
func (w workspace) interact(t *testing.T, payload map[string]any) (int, map[string]any) {
	t.Helper()
	payload["team"] = map[string]any{"id": w.teamID}
	raw, err := json.Marshal(payload)
	require.NoError(t, err)
	body := url.Values{"payload": {string(raw)}}.Encode()
	ts, sig := signedHeaders(body, nil)
	res, err := w.tn.Anonymous(t).ReceiveSlackInteractionWithBodyWithResponse(t.Context(),
		&api.ReceiveSlackInteractionParams{XSlackRequestTimestamp: &ts, XSlackSignature: sig},
		"application/x-www-form-urlencoded", strings.NewReader(body))
	require.NoError(t, err)
	out := map[string]any{}
	if len(strings.TrimSpace(string(res.Body))) > 0 && strings.HasPrefix(strings.TrimSpace(string(res.Body)), "{") {
		require.NoError(t, json.Unmarshal(res.Body, &out))
	}
	return res.StatusCode(), out
}

// modal waits for the modal the command opened to reach its nth update and returns it.
func (w workspace) modal(t *testing.T, trigger string, updates int) slack.View {
	t.Helper()
	opened := w.ws.ExpectEvent[slack.ViewOpened](t, func(e slack.ViewOpened) bool { return e.TriggerID == trigger })
	w.ws.ExpectEvent[slack.ViewUpdated](t, func(e slack.ViewUpdated) bool { return e.ViewID == opened.ViewID && e.Updates == updates })
	return w.ws.View(t, opened.ViewID)
}

type modalView struct {
	CallbackID      string `json:"callback_id"`
	PrivateMetadata string `json:"private_metadata"`
}

func decodeView(t *testing.T, v slack.View) modalView {
	t.Helper()
	var out modalView
	require.NoError(t, json.Unmarshal(v.View, &out))
	return out
}

func viewPayload(v slack.View, meta modalView, values map[string]any) map[string]any {
	view := map[string]any{"id": v.ID, "callback_id": meta.CallbackID, "private_metadata": meta.PrivateMetadata}
	if values != nil {
		view["state"] = map[string]any{"values": values}
	}
	return view
}

// requester is a PAM member who can request a gated account, with a matching Slack account.
type requester struct {
	workspace
	account     pam.Account
	folder      pam.Folder
	user        *harness.Principal
	approver    *harness.Principal
	slackUserID string
}

func newRequester(t *testing.T, h *harness.Stack) requester {
	t.Helper()
	tn := h.NewTenant(t)
	return newRequesterIn(t, installWorkspace(t, tn, newTeamID(), true))
}

func newRequesterIn(t *testing.T, w workspace) requester {
	t.Helper()
	tn := w.tn
	gw := pam.NewOfflineGateway(t, tn)
	folder := pam.NewFolder(t, tn)
	tmpl := pam.NewTemplate(t, tn, gw, pam.WithPolicies(map[string]any{"requires-approval": true}))
	account := pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), folder, tmpl)
	user := pam.NewFolderUser(t, tn, folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)
	approver := pam.NewFolderUser(t, tn, folder, api.AddPamFolderUserMemberJSONBodyRoleAdmin)
	pam.SetApprovers(t, tn, folder, []*harness.Principal{approver})
	return requester{workspace: w, account: account, folder: folder, user: user, approver: approver,
		slackUserID: w.slackUser(t, user.Email)}
}

// submit runs /infisical pam, picks the account and submits the form, returning Infisical's answer.
func (r requester) submit(t *testing.T, duration, reason string) map[string]any {
	t.Helper()
	_, trigger := r.runCommand(t, r.slackUserID, "pam")
	picker := r.modal(t, trigger, 1)
	pickerMeta := decodeView(t, picker)
	status, _ := r.interact(t, map[string]any{
		"type": "block_actions", "user": map[string]any{"id": r.slackUserID}, "trigger_id": id.Nonce(),
		"view":    viewPayload(picker, pickerMeta, nil),
		"actions": []map[string]any{{"action_id": "pam_account", "selected_option": map[string]any{"value": r.account.ID.String()}}},
	})
	require.Equal(t, http.StatusOK, status)
	r.ws.ExpectEvent[slack.ViewUpdated](t, func(e slack.ViewUpdated) bool { return e.ViewID == picker.ID && e.Updates == 2 })
	form := r.ws.View(t, picker.ID)
	status, answer := r.interact(t, map[string]any{
		"type": "view_submission", "user": map[string]any{"id": r.slackUserID},
		"view": viewPayload(form, decodeView(t, form), map[string]any{
			"duration": map[string]any{"value": map[string]any{"selected_option": map[string]any{"value": duration}}},
			"reason":   map[string]any{"value": map[string]any{"value": reason}},
		}),
	})
	require.Equal(t, http.StatusOK, status)
	return answer
}

// onlyRequest is the folder's one access request.
func (r requester) onlyRequest(t *testing.T) (uuid.UUID, string) {
	t.Helper()
	res, err := r.tn.Admin.API.ListPamAccessRequestsWithResponse(t.Context(), &api.ListPamAccessRequestsParams{FolderId: r.folder.ID})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing access requests returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	require.Len(t, res.JSON200.Requests, 1)
	return res.JSON200.Requests[0].Id, res.JSON200.Requests[0].Status
}

// card waits until the requester's card is stored, which its catch-up update follows, and returns it.
func (r requester) card(t *testing.T) slack.Message {
	t.Helper()
	dm := slack.DirectMessageChannel(r.slackUserID)
	posted := r.ws.ExpectEvent[slack.MessagePosted](t, func(e slack.MessagePosted) bool { return e.Channel == dm && e.ThreadTs == "" })
	r.ws.ExpectEvent[slack.MessageUpdated](t, func(e slack.MessageUpdated) bool { return e.Channel == dm && e.Ts == posted.Ts })
	return r.message(t, posted.Ts)
}

func (r requester) message(t *testing.T, ts string) slack.Message {
	t.Helper()
	for _, m := range r.ws.MessagesIn(t, slack.DirectMessageChannel(r.slackUserID)) {
		if m.Ts == ts {
			return m
		}
	}
	require.Failf(t, "no message", "no message %s in the DM", ts)
	return slack.Message{}
}

// actionValue is the value of the card's button with actionID.
func actionValue(t *testing.T, m slack.Message, actionID string) string {
	t.Helper()
	var blocks []struct {
		Elements []struct {
			ActionID string `json:"action_id"`
			Value    string `json:"value"`
		} `json:"elements"`
	}
	require.NoError(t, json.Unmarshal(m.Blocks, &blocks))
	for _, b := range blocks {
		for _, e := range b.Elements {
			if e.ActionID == actionID {
				return e.Value
			}
		}
	}
	require.Failf(t, "no button", "the card has no %s button: %s", actionID, m.Blocks)
	return ""
}

func ephemeralText(t *testing.T, res *api.ReceiveSlackCommandResponse) string {
	t.Helper()
	require.Equalf(t, http.StatusOK, res.StatusCode(), "the command returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	var out struct {
		ResponseType string `json:"response_type"`
		Text         string `json:"text"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &out))
	require.Equal(t, "ephemeral", out.ResponseType)
	return out.Text
}
