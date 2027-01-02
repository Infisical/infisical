// Package accounttypes_test is isolated and self-hosted so its targets and direct gateways never load the shared instance.
package accounttypes_test

import (
	"fmt"
	"os"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/target"
	"github.com/Infisical/infisical/tests/internal/id"
)

// pamAWSKey is the instance's own AWS credential, which assumes the role an AWS IAM account names.
// It is a nonce so the event stream, which keeps only this binary's credentials, carries what it asks STS for.
var pamAWSKey = id.Nonce()

var kinds = []pam.Kind{pam.MySQL, pam.CockroachDB, pam.MongoDB, pam.Redis, pam.ClickHouse, pam.SSH, pam.MSSQL, pam.Oracle}

func TestMain(m *testing.M) {
	signer, err := license.NewSigner()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	key, err := signer.Key(license.V2("harness-pam-account-types", license.Enterprise()))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	opts := []harness.Option{harness.WithInfisicalFile(signer.PublicKeyFile, license.PublicKeyPath)}
	for k, v := range license.SelfHostedEnv(key) {
		opts = append(opts, harness.WithInfisicalEnv(k, v))
	}
	opts = append(opts,
		harness.WithInfisicalEnv("PAM_AWS_ACCESS_KEY_ID", pamAWSKey),
		harness.WithInfisicalEnv("PAM_AWS_SECRET_ACCESS_KEY", aws.SecretAccessKey(pamAWSKey)))
	for _, k := range kinds {
		opts = append(opts, harness.WithInfra(target.Module(k.Spec)))
	}
	harness.Main(m, harness.Isolated, opts...)
}
