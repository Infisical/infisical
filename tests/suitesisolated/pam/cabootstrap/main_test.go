// Package cabootstrap_test runs an instance with a tiny database pool, so a first-connect path that needs a
// second connection inside its transaction deadlocks instead of passing by luck.
package cabootstrap_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/harness"
)

// poolSize is far below the number of gateways the test connects at once.
const poolSize = "4"

func TestMain(m *testing.M) {
	harness.Main(m, harness.Isolated, harness.WithInfisicalEnv("DB_POOL_MAX", poolSize))
}
