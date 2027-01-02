package providers

import (
	"errors"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/errutil"
)

func issueMessages(t *testing.T, err error) string {
	t.Helper()
	var e *errutil.ValidationError
	if !errors.As(err, &e) {
		t.Fatalf("want validation error, got %v", err)
	}
	return e.Error()
}

func TestSecretsManagerOptions(t *testing.T) {
	valid := map[string]any{"keyId": "arn:aws:kms:us-east-1:1:key/abc", "syncSecretMetadataAsTags": true,
		"tags": []any{map[string]any{"key": "team", "value": "a b"}, map[string]any{"key": "env", "value": ""}}}
	if _, err := parseSecretsManagerOptions(valid); err != nil {
		t.Fatal(err)
	}
	cases := map[string]struct {
		options map[string]any
		want    string
	}{
		"bad key id":        {map[string]any{"keyId": "a b"}, invalidKMSKeyID},
		"bad tag key":       {map[string]any{"tags": []any{map[string]any{"key": "a#", "value": "v"}}}, "Invalid resource tag key"},
		"duplicate tags":    {map[string]any{"tags": []any{map[string]any{"key": "a", "value": "1"}, map[string]any{"key": "a", "value": "2"}}}, "Tag keys must be unique"},
		"metadata not bool": {map[string]any{"syncSecretMetadataAsTags": "yes"}, "Expected boolean, received string"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := parseSecretsManagerOptions(c.options)
			if got := issueMessages(t, err); !strings.Contains(got, c.want) {
				t.Fatalf("error %q does not contain %q", got, c.want)
			}
		})
	}
}

func TestSecretsManagerManyToOneRejectsMetadataTags(t *testing.T) {
	err := checkSecretsManagerRequest(map[string]any{"mappingBehavior": "many-to-one"}, map[string]any{"syncSecretMetadataAsTags": true})
	if got := issueMessages(t, err); !strings.Contains(got, manyToOneNoTags) {
		t.Fatalf("error %q", got)
	}
	if err := checkSecretsManagerRequest(map[string]any{"mappingBehavior": "one-to-one"}, map[string]any{"syncSecretMetadataAsTags": true}); err != nil {
		t.Fatal(err)
	}
}

func TestAzureKeyVaultOptions(t *testing.T) {
	if _, err := parseAzureKeyVaultOptions(map[string]any{"disableCertificateImport": true}); err != nil {
		t.Fatal(err)
	}
	if _, err := parseAzureKeyVaultOptions(map[string]any{"disableCertificateImport": "no"}); err == nil {
		t.Fatal("want error")
	}
}
