// Package slackapprovals_test decides approval requests from approvers' Slack DMs.
// Isolated because Slack signs its button clicks with the instance's signing secret,
// which also turns approver DMs on for every organization.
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
