package objectstorage

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestStsSigningRegion(t *testing.T) {
	cases := []struct {
		endpoint string
		region   string
		usable   bool
	}{
		{"", "", false},
		{"not a url", "", false},
		{"https://sts.amazonaws.com", "", false},
		{"https://sts.eu-west-1.amazonaws.com", "eu-west-1", true},
		{"https://sts-fips.us-east-2.amazonaws.com", "us-east-2", true},
		{"https://vpce-0abc.sts.eu-west-1.vpce.amazonaws.com", "eu-west-1", true},
		{"http://localstack:4566", "", true},
	}
	for _, tc := range cases {
		region, usable := stsSigningRegion(tc.endpoint)
		assert.Equal(t, tc.region, region, tc.endpoint)
		assert.Equal(t, tc.usable, usable, tc.endpoint)
	}
}

func TestAWSConnectionExternalIDs(t *testing.T) {
	legacy := &AWSConnection{OrgID: "org", ProjectID: "project", Version: 1}
	assert.Equal(t, []string{"org"}, legacy.externalIDs("secret-manager"))

	projectScoped := &AWSConnection{OrgID: "org", ProjectID: "project", Version: 2}
	assert.Equal(t, []string{"project"}, projectScoped.externalIDs("secret-manager"))
	assert.Equal(t, []string{"org", "project"}, projectScoped.externalIDs("cert-manager"))

	orgScoped := &AWSConnection{OrgID: "org", Version: 2}
	assert.Equal(t, []string{"org"}, orgScoped.externalIDs("secret-manager"))
	assert.Equal(t, []string{"org"}, orgScoped.externalIDs("cert-manager"))
}

func newTestCredentialSource(assume func(context.Context, assumeRoleCall) (Credentials, error)) *AWSCredentialSource {
	return &AWSCredentialSource{Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), assumeRole: assume}
}

func TestAWSCredentialSource_AccessKeyReturnsStoredKeys(t *testing.T) {
	connection := &AWSConnection{OrgID: "org", Method: "access-key", Version: 1}
	require.NoError(t, connection.SetCredentialsJSON([]byte(`{"accessKeyId":"AKIA","secretAccessKey":"shh"}`)))
	source := newTestCredentialSource(func(context.Context, assumeRoleCall) (Credentials, error) {
		t.Fatal("an access key connection must not call STS")
		return Credentials{}, nil
	})

	got, err := source.Credentials(context.Background(), connection, "us-east-1", "")
	require.NoError(t, err)
	assert.Equal(t, Credentials{AccessKeyID: "AKIA", SecretAccessKey: "shh"}, got)
}

func TestAWSCredentialSource_AssumeRoleSignsForTheEndpointRegion(t *testing.T) {
	connection := &AWSConnection{OrgID: "org", Method: "assume-role", Version: 1}
	require.NoError(t, connection.SetCredentialsJSON(
		[]byte(`{"roleArn":"arn:aws:iam::1:role/r","stsEndpoint":"https://sts.eu-west-1.amazonaws.com"}`)))
	var calls []assumeRoleCall
	source := newTestCredentialSource(func(_ context.Context, call assumeRoleCall) (Credentials, error) {
		calls = append(calls, call)
		return Credentials{AccessKeyID: "ASIA", SecretAccessKey: "shh", SessionToken: "token"}, nil
	})

	got, err := source.Credentials(context.Background(), connection, "us-east-1", "")
	require.NoError(t, err)
	assert.Equal(t, "token", got.SessionToken)
	assert.Equal(t, []assumeRoleCall{{
		Region: "eu-west-1", Endpoint: "https://sts.eu-west-1.amazonaws.com",
		RoleARN: "arn:aws:iam::1:role/r", ExternalID: "org",
	}}, calls)
}

func TestAWSCredentialSource_AssumeRoleFallsBackToTheNextExternalID(t *testing.T) {
	connection := &AWSConnection{OrgID: "org", ProjectID: "project", Method: "assume-role", Version: 2}
	require.NoError(t, connection.SetCredentialsJSON([]byte(`{"roleArn":"arn:aws:iam::1:role/r"}`)))
	var tried []string
	source := newTestCredentialSource(func(_ context.Context, call assumeRoleCall) (Credentials, error) {
		tried = append(tried, call.ExternalID)
		assert.Equal(t, "us-west-2", call.Region)
		assert.Empty(t, call.Endpoint)
		if call.ExternalID == "org" {
			return Credentials{}, errors.New("AccessDenied")
		}
		return Credentials{AccessKeyID: "ASIA", SecretAccessKey: "shh"}, nil
	})

	_, err := source.Credentials(context.Background(), connection, "us-west-2", "cert-manager")
	require.NoError(t, err)
	assert.Equal(t, []string{"org", "project"}, tried)
}

func TestAWSCredentialSource_AssumeRoleReturnsTheLastError(t *testing.T) {
	connection := &AWSConnection{OrgID: "org", ProjectID: "project", Method: "assume-role", Version: 2}
	require.NoError(t, connection.SetCredentialsJSON([]byte(`{"roleArn":"arn:aws:iam::1:role/r"}`)))
	source := newTestCredentialSource(func(_ context.Context, call assumeRoleCall) (Credentials, error) {
		return Credentials{}, errors.New("denied for " + call.ExternalID)
	})

	_, err := source.Credentials(context.Background(), connection, "us-west-2", "cert-manager")
	require.EqualError(t, err, "denied for project")
}

func TestAWSCredentialSource_AssumeRoleWithoutKeysIsABadRequest(t *testing.T) {
	connection := &AWSConnection{OrgID: "org", Method: "assume-role", Version: 1}
	require.NoError(t, connection.SetCredentialsJSON([]byte(`{"roleArn":"arn:aws:iam::1:role/r"}`)))
	source := newTestCredentialSource(func(context.Context, assumeRoleCall) (Credentials, error) {
		return Credentials{}, nil
	})

	_, err := source.Credentials(context.Background(), connection, "us-east-1", "")
	var badRequest *errutil.Error
	require.ErrorAs(t, err, &badRequest)
	assert.Equal(t, 400, badRequest.Status)
	assert.Equal(t, "Failed to assume role - verify credentials and role configuration", badRequest.Message)
}

func TestAWSCredentialSource_UnknownMethodFails(t *testing.T) {
	source := newTestCredentialSource(nil)
	_, err := source.Credentials(context.Background(), &AWSConnection{Method: "oidc"}, "us-east-1", "")
	require.ErrorContains(t, err, "unsupported AWS connection method: oidc")
}
