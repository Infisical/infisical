package secretscanning_test

import (
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/fakes/smtp"
	"github.com/Infisical/infisical/tests/fixture/secretscanning"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/stretchr/testify/require"
)

// Event alerts are dispatched by the event outbox relay after the scan commits.
const alertDispatch = 30 * time.Second

func TestGitLabPush_ReportSecret(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should report the secret and email the project admin without it when a commit leaks one", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ds := secretscanning.NewGitLabDataSource(t, tn)
		secret := secretscanning.LeakedToken()
		commit := secretscanning.Commit("REGION=eu\nGITHUB_TOKEN=" + secret + "\n")

		// Action
		ds.Push(t, commit)

		// Assert
		found := secretscanning.WaitForFinding(t, tn.Admin, ds.ID, func(secretscanning.Finding) bool { return true })
		require.Equal(t, "github-pat", found.Rule)
		require.Equal(t, "unresolved", found.Status)
		require.Equal(t, ds.Repository, found.ResourceName)
		require.Equal(t, commit.ID, found.Details.Commit)
		require.Equal(t, commit.Files[0].Path, found.Details.File)
		require.Equal(t, 2, found.Details.StartLine)

		mail := tn.Mail(t).ExpectEvent[smtp.MessageReceived](t, func(e smtp.MessageReceived) bool {
			return e.Recipient == strings.ToLower(tn.Admin.Email) && strings.Contains(e.Message.Subject, "Secrets Detected")
		}, fakenet.Within(alertDispatch))
		require.Contains(t, mail.Message.Body, ds.Repository)
		require.NotContains(t, mail.Message.Body, secret)
	})
}
