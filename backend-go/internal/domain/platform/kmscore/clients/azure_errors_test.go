package clients

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/egress"
)

func TestScrubAzureText(t *testing.T) {
	cases := []struct {
		name    string
		value   any
		secrets []string
		want    string
	}{
		{"keeps the first line", "first\r\nsecond", nil, "first"},
		{"replaces control characters with spaces", "a\tb\x00c", nil, "a b c"},
		{"trims the line", "  padded  ", nil, "padded"},
		{"keeps a line of 300 characters whole", strings.Repeat("x", 300), nil, strings.Repeat("x", 300)},
		{"cuts a line longer than 300 characters", strings.Repeat("x", 301), nil, strings.Repeat("x", 300) + "..."},
		{"redacts every occurrence of every secret", "s1 and s2 and s1", []string{"s1", "s2"}, "[REDACTED] and [REDACTED] and [REDACTED]"},
		{"ignores an empty secret", "text", []string{""}, "text"},
		{"returns nothing for what is not text", 42, nil, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := scrubAzureText(tc.value, tc.secrets); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func entraAnswer(status int, oauthError, description string) error {
	body := fmt.Sprintf(`{"error":%q,"error_description":%q,"trace_id":"trace-1","correlation_id":"corr-1"}`, oauthError, description)
	return &azureHTTPError{status: status, header: http.Header{}, body: []byte(body)}
}

func TestToEntraFailure(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want azureFailureReason
	}{
		{"an expired secret", entraAnswer(401, "invalid_client", "AADSTS7000222: expired"), azureSecretExpired},
		{"a wrong secret", entraAnswer(401, "invalid_client", "AADSTS7000215: invalid"), azureSecretInvalid},
		{"an unknown app", entraAnswer(400, "unauthorized_client", "AADSTS700016: no app"), azureAppNotFound},
		{"an unknown tenant", entraAnswer(400, "invalid_request", "AADSTS90002: no tenant"), azureTenantNotFound},
		{"another refusal", entraAnswer(400, "invalid_scope", "AADSTS70011: scope"), azureCredentialRefused},
		{"throttling by status", entraAnswer(429, "invalid_client", "slow down"), azureEntraThrottled},
		{"throttling by code", entraAnswer(400, "invalid_grant", "AADSTS50196: loop"), azureEntraThrottled},
		{"a transient code", entraAnswer(400, "invalid_client", "AADSTS90033: transient"), azureEntraUnavailable},
		{"a server error", entraAnswer(503, "invalid_client", "AADSTS7000215: invalid"), azureEntraUnavailable},
		{"an error it does not know", entraAnswer(400, "temporarily_unavailable", ""), azureEntraUnavailable},
		{"a timeout", context.DeadlineExceeded, azureTimeout},
		{"no answer", &net.OpError{Op: "dial", Err: fmt.Errorf("connection refused")}, azureEntraUnreachable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := toEntraFailure(tc.err, nil).reason; got != tc.want {
				t.Fatalf("got %s, want %s", got, tc.want)
			}
		})
	}

	t.Run("keeps the codes and trace IDs, and drops what repeats a credential", func(t *testing.T) {
		failure := toEntraFailure(entraAnswer(401, "invalid_client", "AADSTS7000215: bad secret hunter2\nTrace"), []string{"hunter2"})
		detail := failure.detail
		if detail.code != "invalid_client" || detail.innerCode != "AADSTS7000215" || detail.requestID != "trace-1" || detail.correlationID != "corr-1" {
			t.Fatalf("detail = %+v", detail)
		}
		if detail.upstreamMessage != "AADSTS7000215: bad secret [REDACTED]" {
			t.Fatalf("message = %q", detail.upstreamMessage)
		}
		leaky := &azureHTTPError{status: 401, header: http.Header{}, body: []byte(`{"error":"hunter2","trace_id":"not an id"}`)}
		if detail := toEntraFailure(leaky, []string{"hunter2"}).detail; detail.code != "" || detail.requestID != "" {
			t.Fatalf("detail = %+v", detail)
		}
	})

	t.Run("returns a failure it is given as it is", func(t *testing.T) {
		failure := newAzureFailure(azureEntraUnavailable)
		if toEntraFailure(failure, nil) != failure {
			t.Fatal("expected the same failure")
		}
	})
}

func vaultAnswer(status int, innerCode string) error {
	body := `{"error":{"code":"Forbidden","message":"said"}}`
	if innerCode != "" {
		body = fmt.Sprintf(`{"error":{"code":"Forbidden","message":"said","innererror":{"code":%q}}}`, innerCode)
	}
	return &azureHTTPError{status: status, header: http.Header{"X-Ms-Request-Id": {"req-1"}}, body: []byte(body)}
}

func TestToVaultFailure(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want azureFailureReason
	}{
		{"a rejected token", vaultAnswer(401, ""), azureVaultTokenRejected},
		{"the firewall", vaultAnswer(403, "ForbiddenByFirewall"), azureVaultFirewall},
		{"public access disabled", vaultAnswer(403, "ForbiddenByConnection"), azureVaultPublicAccessDisabled},
		{"RBAC", vaultAnswer(403, "ForbiddenByRbac"), azureVaultPermission},
		{"an access policy", vaultAnswer(403, "ForbiddenByPolicy"), azureVaultPermission},
		{"access denied", vaultAnswer(403, "AccessDenied"), azureVaultPermission},
		{"a disabled key", vaultAnswer(403, "KeyDisabled"), azureKeyDisabled},
		{"an expired key", vaultAnswer(403, "KeyExpired"), azureKeyExpired},
		{"a key not yet valid", vaultAnswer(403, "KeyNotYetValid"), azureKeyNotYetValid},
		{"a forbidden operation", vaultAnswer(403, "KeyOperationForbidden"), azureKeyOperations},
		{"another 403", vaultAnswer(403, "Other"), azureVaultForbidden},
		{"a missing key", vaultAnswer(404, ""), azureKeyNotFound},
		{"throttling", vaultAnswer(429, ""), azureVaultThrottled},
		{"a server error", vaultAnswer(502, ""), azureVaultUnavailable},
		{"a bad request", vaultAnswer(400, ""), azureVaultBadRequest},
		{"a redirect", vaultAnswer(302, ""), azureUnexpectedResponse},
		{"a private address", fmt.Errorf("dial: %w", egress.ErrBlocked), azureVaultPrivateAddress},
		{"a host that does not exist", &net.DNSError{Err: "no such host", IsNotFound: true}, azureVaultNotFound},
		{"a DNS failure", &net.DNSError{Err: "server misbehaving"}, azureVaultUnreachable},
		{"a timeout", context.DeadlineExceeded, azureTimeout},
		{"no answer", fmt.Errorf("connection reset"), azureVaultUnreachable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			failure := toVaultFailure(tc.err, nil, "v1")
			if failure.reason != tc.want || failure.detail.keyVersion != "v1" {
				t.Fatalf("got %s (%+v), want %s", failure.reason, failure.detail, tc.want)
			}
		})
	}

	t.Run("keeps the codes, the request ID and what the vault said", func(t *testing.T) {
		detail := toVaultFailure(vaultAnswer(403, "ForbiddenByRbac"), nil, "").detail
		if detail.status != 403 || detail.code != "Forbidden" || detail.innerCode != "ForbiddenByRbac" || detail.requestID != "req-1" || detail.upstreamMessage != "said" {
			t.Fatalf("detail = %+v", detail)
		}
	})
}

func TestToAzureDomainError(t *testing.T) {
	admin := azureErrorContext{operation: "validate", admin: true, vaultHost: "v.vault.azure.net", keyName: "k", tenantID: "t", clientID: "c"}
	reader := azureErrorContext{operation: "unwrap", vaultHost: "v.vault.azure.net", keyName: "k", tenantID: "t", clientID: "c"}

	statuses := []struct {
		reason                    azureFailureReason
		adminStatus, readerStatus int
		readerName                string
	}{
		{azureSecretExpired, 400, 409, ExternalKmsRefusedErrorName},
		{azureVaultPermission, 400, 409, ExternalKmsRefusedErrorName},
		{azureVaultPrivateAddress, 400, 409, ExternalKmsRefusedErrorName},
		{azureVaultNotFound, 400, 500, "InternalServerError"},
		{azureVaultThrottled, 500, 500, "InternalServerError"},
		{azureEntraUnreachable, 500, 500, "InternalServerError"},
		{azureTimeout, 504, 504, "GatewayTimeoutError"},
		{azureUnexpected, 500, 500, "InternalServerError"},
	}
	for _, tc := range statuses {
		t.Run(string(tc.reason), func(t *testing.T) {
			if got := toAzureDomainError(newAzureFailure(tc.reason), admin); got.Status != tc.adminStatus {
				t.Fatalf("admin status = %d, want %d", got.Status, tc.adminStatus)
			}
			got := toAzureDomainError(newAzureFailure(tc.reason), reader)
			if got.Status != tc.readerStatus || got.Name != tc.readerName {
				t.Fatalf("reader = %d %s, want %d %s", got.Status, got.Name, tc.readerStatus, tc.readerName)
			}
		})
	}

	t.Run("tells a reader that a private address is for an instance administrator to allow", func(t *testing.T) {
		got := toAzureDomainError(newAzureFailure(azureVaultPrivateAddress), reader).Message
		want := "Azure Key Vault could not unwrap this project's encryption key: the vault resolves to a private address, which this Infisical instance does not connect to. An instance administrator must set EXTERNAL_KMS_ALLOW_INTERNAL_IP to true to use a vault's private endpoint."
		if got != want {
			t.Fatalf("message = %q", got)
		}
	})

	t.Run("tells a reader to try again when waiting can fix it", func(t *testing.T) {
		wrap := reader
		wrap.operation = "wrap"
		got := toAzureDomainError(newAzureFailure(azureVaultThrottled), wrap).Message
		want := "Azure Key Vault could not wrap this project's encryption key: Azure Key Vault is throttling requests to the vault. Try again shortly. If it continues, an organization admin should check this project's external KMS under Organization Settings > Encryption."
		if got != want {
			t.Fatalf("message = %q", got)
		}
	})

	t.Run("names the key version to an admin when the failure has one, and the key alone otherwise", func(t *testing.T) {
		withVersion := &azureFailure{reason: azureVaultPermission, detail: azureFailureDetail{keyVersion: "v3"}}
		got := toAzureDomainError(withVersion, admin).Message
		if !strings.HasPrefix(got, "Azure app 'c' is not allowed to unwrap with version 'v3' of key 'k' in Azure Key Vault 'v.vault.azure.net'. Assign it the Key Vault Crypto Service Encryption User role") {
			t.Fatalf("message = %q", got)
		}
		got = toAzureDomainError(newAzureFailure(azureVaultPermission), admin).Message
		if !strings.HasPrefix(got, "Azure app 'c' is not allowed to wrap with key 'k' in Azure Key Vault 'v.vault.azure.net'.") {
			t.Fatalf("message = %q", got)
		}
	})

	t.Run("gives a cause with the reason alone when nothing else is known", func(t *testing.T) {
		got := toAzureDomainError(newAzureFailure(azureUnexpected), admin)
		if got.Unwrap() == nil || got.Unwrap().Error() != "Azure Key Vault KMS validate failed [reason=unexpected]" {
			t.Fatalf("cause = %v", got.Unwrap())
		}
	})
}

func TestAzureSignInFailureHold(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want time.Duration
	}{
		{"a refused credential", newAzureFailure(azureSecretInvalid), 30 * time.Second},
		{"throttling with no hint", newAzureFailure(azureEntraThrottled), 15 * time.Second},
		{"throttling with a hint", &azureFailure{reason: azureEntraThrottled, detail: azureFailureDetail{retryAfterSeconds: 20}}, 20 * time.Second},
		{"throttling with a long hint", &azureFailure{reason: azureEntraThrottled, detail: azureFailureDetail{retryAfterSeconds: 600}}, 60 * time.Second},
		{"Entra unavailable", newAzureFailure(azureEntraUnavailable), 0},
		{"another error", context.Canceled, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := azureSignInFailureHold(tc.err); got != tc.want {
				t.Fatalf("got %s, want %s", got, tc.want)
			}
		})
	}
}
