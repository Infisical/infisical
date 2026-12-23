package slackrequests_test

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
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

// Not parallel: it turns slash commands off for the whole instance, and the parallel tests
// below only start once it has turned them back on.
func TestSlackCommand_InstanceSwitch(t *testing.T) {
	h := harness.From(t)

	t.Run("should tell the user how to turn it on when the instance has slash commands off", func(t *testing.T) {
		// Setup
		enableCommands(t, h, true)
		w := installWorkspace(t, h.NewTenant(t), newTeamID(), true)
		enableCommands(t, h, false)
		t.Cleanup(func() { enableCommands(t, h, true) })

		// Action
		res, _ := w.runCommand(t, w.slackUser(t, "x@acme.test"), "pam")

		// Assert
		require.Contains(t, ephemeralText(t, res), "/infisical isn't turned on for this Infisical instance")
		w.ws.ExpectNoEvent[slack.ViewOpened](t, nil)
	})
}

func TestSlackCommand_Pam(t *testing.T) {
	t.Parallel()
	h := harness.From(t)
	enableCommands(t, h, true)

	t.Run("should open the account picker when the Slack email matches a PAM member", func(t *testing.T) {
		t.Parallel()

		// Setup
		r := newRequester(t, h)

		// Action
		res, trigger := r.runCommand(t, r.slackUserID, "pam")

		// Assert
		require.Equal(t, http.StatusOK, res.StatusCode(), apierr.Body(res.Body))
		require.Contains(t, string(r.modal(t, trigger, 1).View), "Pick the account you need")
	})

	t.Run("should offer only the accounts the requester can see when they search", func(t *testing.T) {
		t.Parallel()

		// Setup
		r := newRequester(t, h)
		hiddenFolder := pam.NewFolder(t, r.tn)
		hidden := pam.NewAccount(t, r.tn, fixture.OpenPostgresTarget(t, r.tn), hiddenFolder,
			pam.NewTemplate(t, r.tn, pam.NewOfflineGateway(t, r.tn)))
		_, trigger := r.runCommand(t, r.slackUserID, "pam")
		picker := r.modal(t, trigger, 1)

		// Action
		status, answer := r.interact(t, map[string]any{
			"type": "block_suggestion", "user": map[string]any{"id": r.slackUserID}, "action_id": "pam_account", "value": "",
			"view": viewPayload(picker, decodeView(t, picker), nil),
		})

		// Assert
		require.Equal(t, http.StatusOK, status)
		raw, err := json.Marshal(answer)
		require.NoError(t, err)
		require.Contains(t, string(raw), r.account.ID.String())
		require.NotContains(t, string(raw), hidden.ID.String())
	})

	t.Run("should tell an organization member outside PAM to ask a PAM admin", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		w := installWorkspace(t, tn, newTeamID(), true)
		outsider := tn.NewUser(t, harness.WithName("outsider"))

		// Action
		_, trigger := w.runCommand(t, w.slackUser(t, outsider.Email), "pam")

		// Assert
		require.Contains(t, string(w.modal(t, trigger, 1).View),
			"You aren't a member of PAM in this organization. Ask a PAM admin to add you.")
	})

	t.Run("should say it can't match a Slack account whose email belongs to no member", func(t *testing.T) {
		t.Parallel()

		// Setup
		w := installWorkspace(t, h.NewTenant(t), newTeamID(), true)

		// Action
		_, trigger := w.runCommand(t, w.slackUser(t, "stranger-"+id.Short()+"@elsewhere.test"), "pam")

		// Assert
		require.Contains(t, string(w.modal(t, trigger, 1).View),
			"Infisical couldn't match your Slack account to an organization member.")
	})

	t.Run("should answer the workspace's own setup steps when its integration has slash commands off", func(t *testing.T) {
		t.Parallel()

		// Setup
		w := installWorkspace(t, h.NewTenant(t), newTeamID(), false)

		// Action
		res, _ := w.runCommand(t, w.slackUser(t, "x@acme.test"), "pam")

		// Assert
		require.Contains(t, ephemeralText(t, res), "/infisical isn't turned on for this Slack workspace")
		w.ws.ExpectNoEvent[slack.ViewOpened](t, nil)
	})

	t.Run("should refuse a command whose signature does not match and open nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		r := newRequester(t, h)
		body := url.Values{
			"command": {command}, "text": {"pam"}, "team_id": {r.teamID}, "user_id": {r.slackUserID}, "trigger_id": {id.Nonce()},
		}.Encode()

		// Action
		res := r.postCommand(t, body, new("v0=0000"))

		// Assert
		require.Equal(t, http.StatusUnauthorized, res.StatusCode())
		r.ws.ExpectNoEvent[slack.ViewOpened](t, nil)
	})
}

func TestSlackRequest_Lifecycle(t *testing.T) {
	t.Parallel()
	h := harness.From(t)
	enableCommands(t, h, true)

	t.Run("should create the request and DM a pending card when the form is submitted", func(t *testing.T) {
		t.Parallel()

		// Setup
		r := newRequester(t, h)

		// Action
		answer := r.submit(t, "1h", "investigating an incident")

		// Assert
		require.Equal(t, "clear", answer["response_action"])
		_, status := r.onlyRequest(t)
		require.Equal(t, "pending", status)
		require.Contains(t, string(r.card(t).Blocks), "Access request pending")
	})

	t.Run("should show the form's error and create nothing when no duration is picked", func(t *testing.T) {
		t.Parallel()

		// Setup
		r := newRequester(t, h)

		// Action
		answer := r.submit(t, "", "investigating an incident")

		// Assert
		require.Equal(t, "errors", answer["response_action"])
		require.Equal(t, map[string]any{"duration": "Pick a duration."}, answer["errors"])
		res, err := r.tn.Admin.API.ListPamAccessRequestsWithResponse(t.Context(), &api.ListPamAccessRequestsParams{FolderId: r.folder.ID})
		require.NoError(t, err)
		require.NotNil(t, res.JSON200)
		require.Empty(t, res.JSON200.Requests)
	})

	t.Run("should mark the card approved and reply in its thread when an approver approves", func(t *testing.T) {
		t.Parallel()

		// Setup
		r := newRequester(t, h)
		r.submit(t, "1h", "investigating an incident")
		card := r.card(t)
		requestID, _ := r.onlyRequest(t)
		mark := r.ws.Mark(t)

		// Action
		pam.Approve(t, r.approver, requestID)

		// Assert
		r.ws.ExpectEvent[slack.MessageUpdated](t, func(e slack.MessageUpdated) bool {
			return e.Ts == card.Ts && strings.HasPrefix(e.Text, "Access request approved")
		}, fakenet.Since(mark))
		reply := r.ws.ExpectEvent[slack.MessagePosted](t, func(e slack.MessagePosted) bool { return e.ThreadTs == card.Ts })
		require.Contains(t, string(r.message(t, card.Ts).Blocks), "Access request approved")
		require.Equal(t, "Your request for "+r.account.Path()+" was approved.", reply.Text)
	})

	t.Run("should cancel the request and mark the card cancelled when the requester presses Cancel", func(t *testing.T) {
		t.Parallel()

		// Setup
		r := newRequester(t, h)
		r.submit(t, "1h", "investigating an incident")
		card := r.card(t)
		mark := r.ws.Mark(t)

		// Action
		status, _ := r.interact(t, map[string]any{
			"type": "block_actions", "user": map[string]any{"id": r.slackUserID}, "trigger_id": id.Nonce(),
			"actions": []map[string]any{{"action_id": "pam_cancel", "value": actionValue(t, card, "pam_cancel")}},
		})

		// Assert
		require.Equal(t, http.StatusOK, status)
		r.ws.ExpectEvent[slack.MessageUpdated](t, func(e slack.MessageUpdated) bool {
			return e.Ts == card.Ts && strings.HasPrefix(e.Text, "Access request cancelled")
		}, fakenet.Since(mark))
		_, requestStatus := r.onlyRequest(t)
		require.Equal(t, "cancelled", requestStatus)
		require.Contains(t, string(r.message(t, card.Ts).Blocks), "Access request cancelled")
	})

	t.Run("should leave the request alone when someone else presses the requester's Cancel", func(t *testing.T) {
		t.Parallel()

		// Setup
		r := newRequester(t, h)
		r.submit(t, "1h", "investigating an incident")
		card := r.card(t)
		other := r.slackUser(t, r.approver.Email)
		mark := r.ws.Mark(t)

		// Action
		status, _ := r.interact(t, map[string]any{
			"type": "block_actions", "user": map[string]any{"id": other}, "trigger_id": id.Nonce(),
			"actions": []map[string]any{{"action_id": "pam_cancel", "value": actionValue(t, card, "pam_cancel")}},
		})

		// Assert
		require.Equal(t, http.StatusOK, status)
		r.ws.ExpectNoEvent[slack.MessageUpdated](t, func(e slack.MessageUpdated) bool {
			return !strings.HasPrefix(e.Text, "Access request pending")
		}, fakenet.Since(mark))
		_, requestStatus := r.onlyRequest(t)
		require.Equal(t, "pending", requestStatus)
	})
}

func TestSlackCommand_SharedWorkspace(t *testing.T) {
	t.Parallel()
	h := harness.From(t)
	enableCommands(t, h, true)

	t.Run("should file the request in the member's own organization when another one shares the workspace", func(t *testing.T) {
		t.Parallel()

		// Setup
		first := newRequester(t, h)
		second := newRequesterIn(t, first.share(t, h.NewTenant(t)))

		// Action
		answer := second.submit(t, "1h", "investigating an incident")

		// Assert
		require.Equal(t, "clear", answer["response_action"])
		_, status := second.onlyRequest(t)
		require.Equal(t, "pending", status)
		res, err := first.tn.Admin.API.ListPamAccessRequestsWithResponse(t.Context(), &api.ListPamAccessRequestsParams{FolderId: first.folder.ID})
		require.NoError(t, err)
		require.NotNil(t, res.JSON200)
		require.Empty(t, res.JSON200.Requests)
	})
}
