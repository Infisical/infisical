// Package slackrequests_test covers requesting PAM access from Slack's /infisical pam.
// Isolated because slash commands and the Slack signing secret are instance-wide settings.
package slackrequests_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/postgres"
)

func TestMain(m *testing.M) {
	harness.Main(m, harness.Isolated, harness.WithInfra(postgres.Module(postgres.Named(fixture.PostgresTargetInstance))))
}
