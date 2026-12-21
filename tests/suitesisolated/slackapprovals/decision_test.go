package slackapprovals_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/fakes/slack"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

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

	t.Run("should ignore an Approve click from a Slack user the DM was not sent to and keep the request pending", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)
		mark := f.ws.Mark(t)

		// Action
		f.click(t, f.strangerSlackID, "approval_approve", msg.messageID)

		// Assert
		f.ws.ExpectNoEvent[slack.EphemeralPosted](t, nil, fakenet.Since(mark), fakenet.Within(5*time.Second))
		f.ws.ExpectNoEvent[slack.MessageUpdated](t, nil, fakenet.Since(mark), fakenet.Within(time.Second))
		got := f.request(t, requestID).JSON200.Request
		require.Equal(t, "pending", got.Status)
		require.Empty(t, got.Steps[0].Approvals)
	})

	t.Run("should ignore a deny submission from a Slack user the DM was not sent to and keep the request pending", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)
		mark := f.ws.Mark(t)

		// Action
		f.submitDeny(t, f.strangerSlackID, msg.messageID, "not mine to deny")

		// Assert
		f.ws.ExpectNoEvent[slack.EphemeralPosted](t, nil, fakenet.Since(mark), fakenet.Within(5*time.Second))
		got := f.request(t, requestID).JSON200.Request
		require.Equal(t, "pending", got.Status)
		require.Empty(t, got.Steps[0].Approvals)
	})

	t.Run("should refuse an interaction whose Slack signature does not match and keep the request pending", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)
		mark := f.ws.Mark(t)
		payload := f.blockAction(t, f.approverSlackID, "approval_approve", msg.messageID, "trigger")

		// Action
		res := f.post(t, "not-the-signing-secret", payload)

		// Assert
		require.Equal(t, http.StatusUnauthorized, res.StatusCode())
		require.Equal(t, "Slack request signature is missing, expired or invalid", apierr.Message(res.Body))
		f.ws.ExpectNoEvent[slack.EphemeralPosted](t, nil, fakenet.Since(mark), fakenet.Within(time.Second))
		got := f.request(t, requestID).JSON200.Request
		require.Equal(t, "pending", got.Status)
		require.Empty(t, got.Steps[0].Approvals)
	})

	t.Run("should not decide the request again when the approver clicks Approve after approving it", func(t *testing.T) {
		// Setup
		f := newDMFolder(t, h)
		requestID, msg := f.requestAccess(t)
		f.click(t, f.approverSlackID, "approval_approve", msg.messageID)
		require.Equal(t, "approved", f.waitDecided(t, requestID))
		mark := f.ws.Mark(t)

		// Action
		f.click(t, f.approverSlackID, "approval_approve", msg.messageID)

		// Assert
		// The approval's DM rewrite deletes the stored DM in the background. A click before that gets told the request
		// is decided, one after it is ignored, and the test can't hold the rewrite back to pick one.
		reply, replied := f.ws.AwaitEvent[slack.EphemeralPosted](t, func(e slack.EphemeralPosted) bool {
			return e.Channel == msg.channel && e.User == f.approverSlackID
		}, fakenet.Since(mark), fakenet.Within(5*time.Second))
		if replied {
			require.Equal(t, "This request is already approved.", reply.Text)
		}
		got := f.request(t, requestID).JSON200.Request
		require.Equal(t, "approved", got.Status)
		require.Len(t, got.Steps[0].Approvals, 1)
	})
}
