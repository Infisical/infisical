// Package directgateway_test dials PAM targets through gateways that listen for direct
// connections. Isolated because Infisical Cloud refuses them, so the instance runs self-hosted.
package directgateway_test

import (
	"fmt"
	"os"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/postgres"
)

func TestMain(m *testing.M) {
	signer, err := license.NewSigner()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	key, err := signer.Key(license.V2("harness-pam-direct", license.Enterprise()))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	opts := []harness.Option{
		harness.WithInfisicalFile(signer.PublicKeyFile, license.PublicKeyPath),
		harness.WithInfra(postgres.Module(postgres.Named(fixture.PostgresTargetInstance))),
	}
	for k, v := range license.SelfHostedEnv(key) {
		opts = append(opts, harness.WithInfisicalEnv(k, v))
	}
	harness.Main(m, harness.Isolated, opts...)
}
