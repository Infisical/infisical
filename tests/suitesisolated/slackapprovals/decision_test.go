package slackapprovals_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/slack"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const strangerReply = "This approval request was sent to another approver, so you can't approve or deny it from this message."

// waitDecided polls the request until it leaves pending and returns its status.
func (f dmFolder) waitDecided(t *testing.T, requestID uuid.UUID) string {
	t.Helper()
	var status string
	wait.Until(t, "the request to be decided", func() bool {
		status = f.request(t, requestID).JSON200.Request.Status
		return status != "pending"
	})
	return status
}

func TestSlackApprovalDecision(t *testing.T) {
	h := harness.From(t)

	t.Run("should approve the request as the approver and rewrite the DM when they click Approve", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)

		// Action
		f.click(t, f.approverSlackID, "approval_approve", msg.messageID)

		// Assert
		require.Equal(t, "approved", f.waitDecided(t, requestID))
		approvals := f.request(t, requestID).JSON200.Request.Steps[0].Approvals
		require.Len(t, approvals, 1)
		require.Equal(t, f.approver.ID, approvals[0].ApproverUserId)
		require.Equal(t, "approved", approvals[0].Decision)
		f.ws.ExpectEvent[slack.MessageUpdated](t, func(e slack.MessageUpdated) bool { return e.Channel == msg.channel && e.Ts == msg.ts })
	})

	t.Run("should open the deny dialog on Deny and reject with the reason the approver submits", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)
		trigger := f.click(t, f.approverSlackID, "approval_deny", msg.messageID)
		f.ws.ExpectEvent[slack.ModalOpened](t, func(e slack.ModalOpened) bool {
			return e.TriggerID == trigger && e.CallbackID == "approval_deny" && e.PrivateMetadata == msg.messageID
		})
		require.Equal(t, "pending", f.request(t, requestID).JSON200.Request.Status)

		// Action
		f.submitDeny(t, f.approverSlackID, msg.messageID, "not during the freeze")

		// Assert
		require.Equal(t, "rejected", f.waitDecided(t, requestID))
		approvals := f.request(t, requestID).JSON200.Request.Steps[0].Approvals
		require.Len(t, approvals, 1)
		require.Equal(t, "rejected", approvals[0].Decision)
		require.NotNil(t, approvals[0].Comment)
		require.Equal(t, "not during the freeze", *approvals[0].Comment)
		f.ws.ExpectEvent[slack.MessageUpdated](t, func(e slack.MessageUpdated) bool { return e.Channel == msg.channel && e.Ts == msg.ts })
	})

	t.Run("should tell a Slack user the DM was not sent to that they can't act on it when they click Approve and keep the request pending", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)
		mark := f.ws.Mark(t)

		// Action
		f.click(t, f.strangerSlackID, "approval_approve", msg.messageID)

		// Assert
		f.ws.ExpectEvent[slack.EphemeralPosted](t, func(e slack.EphemeralPosted) bool {
			return e.Channel == msg.channel && e.User == f.strangerSlackID && e.Text == strangerReply
		}, fakenet.Since(mark))
		f.ws.ExpectNoEvent[slack.MessageUpdated](t, nil, fakenet.Since(mark), fakenet.Within(time.Second))
		got := f.request(t, requestID).JSON200.Request
		require.Equal(t, "pending", got.Status)
		require.Empty(t, got.Steps[0].Approvals)
	})

	t.Run("should tell a Slack user the DM was not sent to that they can't act on it when they submit a denial and keep the request pending", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)
		mark := f.ws.Mark(t)

		// Action
		f.submitDeny(t, f.strangerSlackID, msg.messageID, "not mine to deny")

		// Assert
		f.ws.ExpectEvent[slack.EphemeralPosted](t, func(e slack.EphemeralPosted) bool {
			return e.Channel == msg.channel && e.User == f.strangerSlackID && e.Text == strangerReply
		}, fakenet.Since(mark))
		got := f.request(t, requestID).JSON200.Request
		require.Equal(t, "pending", got.Status)
		require.Empty(t, got.Steps[0].Approvals)
	})

	t.Run("should refuse an interaction whose Slack signature does not match and keep the request pending", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)
		mark := f.ws.Mark(t)
		in, err := slack.NewInteraction("not-the-signing-secret", map[string]any{
			"type":       "block_actions",
			"user":       map[string]any{"id": f.approverSlackID},
			"team":       map[string]any{"id": f.ws.State(t).Team.ID},
			"trigger_id": "trigger",
			"actions":    []map[string]any{{"action_id": "approval_approve", "value": msg.messageID}},
		})
		require.NoError(t, err)

		// Action
		res, err := f.tn.Anonymous(t).HandleSlackInteractionWithBodyWithResponse(t.Context(),
			&api.HandleSlackInteractionParams{XSlackRequestTimestamp: &in.Timestamp, XSlackSignature: &in.Signature},
			"application/x-www-form-urlencoded", strings.NewReader(in.Body))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusUnauthorized, res.StatusCode())
		require.Equal(t, "Slack request signature is missing, expired or invalid", apierr.Message(res.Body))
		f.ws.ExpectNoEvent[slack.EphemeralPosted](t, nil, fakenet.Since(mark), fakenet.Within(time.Second))
		got := f.request(t, requestID).JSON200.Request
		require.Equal(t, "pending", got.Status)
		require.Empty(t, got.Steps[0].Approvals)
	})

	t.Run("should tell the approver the request is already decided when they click Approve after deciding it", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)
		f.click(t, f.approverSlackID, "approval_approve", msg.messageID)
		require.Equal(t, "approved", f.waitDecided(t, requestID))

		// Action
		f.click(t, f.approverSlackID, "approval_approve", msg.messageID)

		// Assert
		f.ws.ExpectEvent[slack.EphemeralPosted](t, func(e slack.EphemeralPosted) bool {
			return e.Channel == msg.channel && e.User == f.approverSlackID && e.Text == "This request is already approved."
		})
	})
}
