// Package scheduled_test runs PAM's scheduled jobs on demand; isolated because the trigger route is instance-wide.
package scheduled_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/postgres"
)

func TestMain(m *testing.M) {
	harness.Main(m, harness.Isolated,
		harness.WithInfisicalEnv("ALLOW_CRON_JOB_TRIGGER", "true"),
		harness.WithInfra(postgres.Module(postgres.Named(fixture.PostgresTargetInstance))))
}
