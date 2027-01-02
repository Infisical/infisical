package bootstrap

import (
	"bytes"
	"context"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWelcomeMessage_NewInstance(t *testing.T) {
	require.Equal(t,
		"Welcome to Infisical\n\nCreate your Infisical administrator account at:\nhttp://localhost:8080/admin/signup\n\n",
		WelcomeMessage(false, "", 8080))
}

func TestWelcomeMessage_InitializedInstance(t *testing.T) {
	require.Equal(t,
		"Welcome back!\n\nTo access Infisical Administrator Panel open\nhttps://app.example.com/admin\n\nTo access Infisical server\nhttps://app.example.com\n\n",
		WelcomeMessage(true, "https://app.example.com", 8080))
}

func TestCheck_DevelopmentModeSkipsChecks(t *testing.T) {
	var out bytes.Buffer

	Check(context.Background(), &CheckOptions{
		Out: &out, DevelopmentMode: true,
		VerifySMTP: func(context.Context) bool { t.Fatal("SMTP must not be checked"); return false },
	})

	require.Equal(t, "Development mode. Skipping initial check\n", out.String())
}

// smtpTestPass is a fixture for the fake server below, not a credential.
