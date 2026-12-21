// Package slackapprovals_test decides approval requests from approvers' Slack DMs. It's
// isolated because the signing secret it needs also turns approver DMs on for every org.
package slackapprovals_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fakes/slack"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/postgres"
)

func TestMain(m *testing.M) {
	harness.Main(m, harness.Isolated,
		harness.WithInfisicalEnv("WORKFLOW_SLACK_SIGNING_SECRET", slack.SigningSecret),
		harness.WithInfra(postgres.Module(postgres.Named(fixture.PostgresTargetInstance))))
}
