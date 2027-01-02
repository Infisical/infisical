package ratelimits_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/harness"
)

// The shared instance runs with rate limiting off, so these tests get an instance of their own
// with it on.
func TestMain(m *testing.M) {
	harness.Main(m, harness.Isolated, harness.WithInfisicalEnv("RATE_LIMIT_ENABLED", "true"))
}
