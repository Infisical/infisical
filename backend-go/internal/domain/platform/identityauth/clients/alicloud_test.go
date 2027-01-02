package clients

import (
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
)

// The signature holds "+", "/" and "=", which must reach STS percent-encoded.
const aliCloudSignedURL = "https://sts.aliyuncs.com?AccessKeyId=LTAI5t&Action=GetCallerIdentity&Format=JSON&Signature=a%2Bb%2Fc%3D" +
	"&SignatureMethod=HMAC-SHA1&SignatureNonce=nonce-1&SignatureVersion=1.0&Timestamp=2026-01-01T00%3A00%3A00Z&Version=2015-04-01"

func aliCloudSigned() *service.AliCloudSignedRequest {
	return &service.AliCloudSignedRequest{
		Action: "GetCallerIdentity", Format: "JSON", Version: "2015-04-01", AccessKeyID: "LTAI5t", SignatureMethod: "HMAC-SHA1",
		Timestamp: "2026-01-01T00:00:00Z", SignatureVersion: "1.0", SignatureNonce: "nonce-1", Signature: "a+b/c=",
	}
}

func TestAliCloudGetCallerIdentity(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	t.Run("STS receives exactly the signed parameters and names the caller", func(t *testing.T) {
		provider := &fakeProvider{t: t, responses: map[string]any{
			aliCloudSignedURL: map[string]any{"Arn": "acs:ram::1234567890123456:role/app", "RequestId": "req-1"},
		}}
		client := &AliCloudSTS{HTTP: provider.client(), Logger: logger}
		caller, err := client.GetCallerIdentity(t.Context(), "identity-1", aliCloudSigned())
		if err != nil || caller.ARN != "acs:ram::1234567890123456:role/app" {
			t.Fatalf("GetCallerIdentity = %+v, %v", caller, err)
		}
		if len(provider.requested) != 1 || provider.requested[0] != aliCloudSignedURL {
			t.Fatalf("requested %v", provider.requested)
		}
	})

	t.Run("a request STS refuses fails the login", func(t *testing.T) {
		provider := &fakeProvider{t: t, responses: map[string]any{}}
		client := &AliCloudSTS{HTTP: provider.client(), Logger: logger}
		_, err := client.GetCallerIdentity(t.Context(), "identity-1", aliCloudSigned())
		assertAPIError(t, err, http.StatusInternalServerError, "InternalServerError", "Failed to authenticate with Alibaba Cloud")
	})
}

func TestToLoggableIdentifier(t *testing.T) {
	for value, want := range map[any]string{
		"SignatureDoesNotMatch": "SignatureDoesNotMatch", "req-1:2/3": "req-1:2/3",
		"has space": "", "": "", 42: "", nil: "",
	} {
		if got := toLoggableIdentifier(value); got != want {
			t.Errorf("toLoggableIdentifier(%v) = %q, want %q", value, got, want)
		}
	}
}
