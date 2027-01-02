// Package acmassumerole_test scans AWS Certificate Manager through an App Connection that
// assumes a customer's role. Isolated because the role is assumed with Infisical's own
// AWS credential, which is instance-wide configuration.
package acmassumerole_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/id"
)

// instanceKey is Infisical's own AWS credential, the one App Connections assume
// customers' roles with.
var instanceKey = id.Nonce()

func TestMain(m *testing.M) {
	pki.CapParallel()
	harness.Main(m, harness.Isolated,
		harness.WithInfisicalEnv("INF_APP_CONNECTION_AWS_ACCESS_KEY_ID", instanceKey),
		harness.WithInfisicalEnv("INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY", aws.SecretAccessKey(instanceKey)))
}
