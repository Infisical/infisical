package clients

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	testAzureVaultHost = "my-vault.vault.azure.net"
	testAzureKeyName   = "infisical-key"
	testAzureSecret    = "client-secret-value"
)

// fakeAzure is Entra and one Key Vault key behind a local server. It "wraps" by prefixing the plaintext with the
// key version, which is enough to tell which version a blob belongs to.
type fakeAzure struct {
	t      *testing.T
	server *httptest.Server

	mu             sync.Mutex
	currentVersion string
	tokensIssued   int
	expiresIn      any
	requests       []string
	authorizations []string
	// respond overrides the answer for a request; returning false falls through to the default behavior.
	respond func(w http.ResponseWriter, r *http.Request, body []byte) bool
}

func newFakeAzure(t *testing.T) *fakeAzure {
	t.Helper()
	f := &fakeAzure{t: t, currentVersion: "v1", expiresIn: 3600}
	f.server = httptest.NewServer(http.HandlerFunc(f.handle))
	t.Cleanup(f.server.Close)
	return f
}

func vaultError(w http.ResponseWriter, status int, code, innerCode, message string) {
	body := map[string]any{"code": code, "message": message}
	if innerCode != "" {
		body["innererror"] = map[string]any{"code": innerCode}
	}
	w.Header().Set("x-ms-request-id", "req-123")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": body})
}

func (f *fakeAzure) handle(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, r.Method+" "+r.URL.RequestURI())
	f.authorizations = append(f.authorizations, r.Header.Get("Authorization"))
	respond := f.respond
	version := f.currentVersion
	f.mu.Unlock()
	if respond != nil && respond(w, r, body) {
		return
	}

	keyPath := "/keys/" + testAzureKeyName
	switch {
	case strings.HasSuffix(r.URL.Path, "/oauth2/v2.0/token"):
		f.mu.Lock()
		f.tokensIssued++
		token := "token-" + string(rune('0'+f.tokensIssued))
		expiresIn := f.expiresIn
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": token, "expires_in": expiresIn})
	case r.Method == http.MethodGet && r.URL.Path == keyPath:
		_ = json.NewEncoder(w).Encode(map[string]any{
			"key":        map[string]any{"kty": "RSA", "key_ops": []string{"wrapKey", "unwrapKey"}},
			"attributes": map[string]any{"enabled": true},
		})
	case r.URL.Path == keyPath+"/wrapkey":
		var req struct{ Alg, Value string }
		_ = json.Unmarshal(body, &req)
		plaintext, _ := base64.RawURLEncoding.DecodeString(req.Value)
		ciphertext := append([]byte(version+":"), plaintext...)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"kid":   "https://" + testAzureVaultHost + keyPath + "/" + version,
			"value": base64.RawURLEncoding.EncodeToString(ciphertext),
		})
	case strings.HasPrefix(r.URL.Path, keyPath+"/") && strings.HasSuffix(r.URL.Path, "/unwrapkey"):
		urlVersion := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, keyPath+"/"), "/unwrapkey")
		var req struct{ Alg, Value string }
		_ = json.Unmarshal(body, &req)
		ciphertext, _ := base64.RawURLEncoding.DecodeString(req.Value)
		plaintext, ok := bytes.CutPrefix(ciphertext, []byte(urlVersion+":"))
		if !ok {
			vaultError(w, http.StatusBadRequest, "BadParameter", "", "Decryption failed")
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"value": base64.RawURLEncoding.EncodeToString(plaintext)})
	default:
		vaultError(w, http.StatusNotFound, "KeyNotFound", "", "not found")
	}
}

func (f *fakeAzure) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

func (f *fakeAzure) seen() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.requests...)
}

func testAzureInputs() models.AzureInputs {
	return models.AzureInputs{
		Credential: models.AzureCredential{
			Type: models.AzureCredentialClientSecret,
			Data: models.AzureCredentialData{TenantID: "tenant-1", ClientID: "client-1", ClientSecret: testAzureSecret},
		},
		VaultBaseURL: "https://My-Vault.vault.azure.net/",
		KeyName:      testAzureKeyName,
	}
}

func (f *fakeAzure) client(p *Providers, kmsID *uuid.UUID) *azureClient {
	f.t.Helper()
	client, err := newAzureClient(p, testAzureInputs(), kmsID)
	if err != nil {
		f.t.Fatalf("newAzureClient: %v", err)
	}
	client.entraAuthority = f.server.URL
	client.vaultOrigin = f.server.URL
	return client
}

func testProviders() *Providers { return &Providers{Egress: egress.Policy{AllowInternal: true}} }

func requireAzureError(t *testing.T, err error, status int, name string, contains ...string) *errutil.Error {
	t.Helper()
	var domainErr *errutil.Error
	if !errors.As(err, &domainErr) {
		t.Fatalf("expected an errutil.Error, got %v", err)
	}
	if domainErr.Status != status || domainErr.Name != name {
		t.Fatalf("expected %d %s, got %d %s (%s)", status, name, domainErr.Status, domainErr.Name, domainErr.Message)
	}
	for _, part := range contains {
		if !strings.Contains(domainErr.Message, part) {
			t.Fatalf("expected message to contain %q, got %q", part, domainErr.Message)
		}
	}
	if strings.Contains(domainErr.Message, testAzureSecret) || strings.Contains(domainErr.Error(), testAzureSecret) {
		t.Fatalf("the client secret leaked into the error: %v", domainErr)
	}
	return domainErr
}

func TestNewAzureClient(t *testing.T) {
	t.Run("refuses a host that is not a Key Vault", func(t *testing.T) {
		inputs := testAzureInputs()
		inputs.VaultBaseURL = "https://evil.example.com"
		_, err := newAzureClient(testProviders(), inputs, nil)
		requireAzureError(t, err, http.StatusBadRequest, "BadRequest", "Vault base URL must be an Azure Key Vault URL.")
	})
	t.Run("calls the vault by its lowercased host whatever case and trailing slash it was given", func(t *testing.T) {
		client, err := newAzureClient(testProviders(), testAzureInputs(), nil)
		if err != nil {
			t.Fatal(err)
		}
		if client.keyURL() != "https://my-vault.vault.azure.net/keys/infisical-key" {
			t.Fatalf("unexpected key URL %s", client.keyURL())
		}
	})
}

func TestAzureEncryptDecrypt(t *testing.T) {
	ctx := context.Background()

	t.Run("wraps a data key into a blob naming the version, and opens it after a rotation", func(t *testing.T) {
		azure := newFakeAzure(t)
		client := azure.client(testProviders(), nil)
		dataKey := bytes.Repeat([]byte{7}, 32)

		blob, err := client.Encrypt(ctx, dataKey)
		if err != nil {
			t.Fatal(err)
		}
		wrapped, err := models.AzureWrappedKeyFromBytes(blob)
		if err != nil || wrapped.KeyVersion != "v1" {
			t.Fatalf("expected a v1 blob, got %+v (%v)", wrapped, err)
		}

		azure.set(func() { azure.currentVersion = "v2" })
		plaintext, err := client.Decrypt(ctx, blob)
		if err != nil || !bytes.Equal(plaintext, dataKey) {
			t.Fatalf("decrypt = %x, %v", plaintext, err)
		}
		newer, err := client.Encrypt(ctx, dataKey)
		if err != nil {
			t.Fatal(err)
		}
		if wrapped, _ := models.AzureWrappedKeyFromBytes(newer); wrapped.KeyVersion != "v2" {
			t.Fatalf("expected the newest version, got %s", wrapped.KeyVersion)
		}

		want := []string{
			"POST /tenant-1/oauth2/v2.0/token",
			"POST /keys/infisical-key/wrapkey?api-version=7.4",
			"POST /keys/infisical-key/v1/unwrapkey?api-version=7.4",
			"POST /keys/infisical-key/v1/unwrapkey?api-version=7.4",
			"POST /keys/infisical-key/wrapkey?api-version=7.4",
			"POST /keys/infisical-key/v2/unwrapkey?api-version=7.4",
		}
		if got := azure.seen(); strings.Join(got, "\n") != strings.Join(want, "\n") {
			t.Fatalf("requests:\n%s", strings.Join(got, "\n"))
		}
		if azure.authorizations[1] != "Bearer token-1" {
			t.Fatalf("unexpected authorization %q", azure.authorizations[1])
		}
	})

	t.Run("refuses a plaintext outside 1 to 190 bytes without calling out", func(t *testing.T) {
		azure := newFakeAzure(t)
		client := azure.client(testProviders(), nil)
		_, err := client.Encrypt(ctx, make([]byte, 191))
		requireAzureError(t, err, http.StatusBadRequest, "BadRequest", "An Azure Key Vault key can wrap between 1 and 190 bytes, and was given 191.")
		_, err = client.Encrypt(ctx, nil)
		requireAzureError(t, err, http.StatusBadRequest, "BadRequest", "was given 0.")
		if len(azure.seen()) != 0 {
			t.Fatalf("expected no requests, got %v", azure.seen())
		}
	})

	t.Run("refuses a blob that is not an Azure blob without calling out", func(t *testing.T) {
		azure := newFakeAzure(t)
		_, err := azure.client(testProviders(), nil).Decrypt(ctx, []byte("not a blob"))
		requireAzureError(t, err, http.StatusBadRequest, "BadRequest", "was not wrapped by Azure Key Vault")
		if len(azure.seen()) != 0 {
			t.Fatalf("expected no requests, got %v", azure.seen())
		}
	})

	t.Run("reuses the access token across clients on the same cache, but not across client secrets", func(t *testing.T) {
		azure := newFakeAzure(t)
		providers := testProviders()
		first, second := azure.client(providers, nil), azure.client(providers, nil)
		blob, err := first.Encrypt(ctx, []byte("key"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := second.Decrypt(ctx, blob); err != nil {
			t.Fatal(err)
		}
		if azure.tokensIssued != 1 {
			t.Fatalf("expected one sign-in, got %d", azure.tokensIssued)
		}

		other := azure.client(providers, nil)
		other.inputs.Credential.Data.ClientSecret = "another-secret"
		other.tokenKey = azureTokenKey("tenant-1", "client-1", "another-secret", azureVaultTokenScope)
		if _, err := other.Decrypt(ctx, blob); err != nil {
			t.Fatal(err)
		}
		if azure.tokensIssued != 2 {
			t.Fatalf("expected a second sign-in, got %d", azure.tokensIssued)
		}
	})

	t.Run("signs in for every call when the token is too short-lived to keep, and reads a lifetime given as text", func(t *testing.T) {
		azure := newFakeAzure(t)
		azure.expiresIn = 300
		client := azure.client(testProviders(), nil)
		blob, err := client.Encrypt(ctx, []byte("key"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := client.Decrypt(ctx, blob); err != nil {
			t.Fatal(err)
		}
		if azure.tokensIssued != 2 {
			t.Fatalf("expected two sign-ins, got %d", azure.tokensIssued)
		}
		azure.set(func() { azure.expiresIn = "3600" })
		for range 3 {
			if _, err := client.Decrypt(ctx, blob); err != nil {
				t.Fatal(err)
			}
		}
		if azure.tokensIssued != 3 {
			t.Fatalf("expected three sign-ins, got %d", azure.tokensIssued)
		}
	})

	t.Run("reads a value the vault sends as padded base64", func(t *testing.T) {
		azure := newFakeAzure(t)
		azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			if !strings.HasSuffix(r.URL.Path, "/unwrapkey") {
				return false
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"value": base64.URLEncoding.EncodeToString([]byte("four"))})
			return true
		}
		wrapped, _ := models.NewAzureWrappedKey("v1", []byte("x"))
		plaintext, err := azure.client(testProviders(), nil).Decrypt(ctx, wrapped.Bytes())
		if err != nil || string(plaintext) != "four" {
			t.Fatalf("decrypt = %q, %v", plaintext, err)
		}
	})

	t.Run("hands back no blob when the vault names another key in its answer", func(t *testing.T) {
		azure := newFakeAzure(t)
		azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			if !strings.HasSuffix(r.URL.Path, "/wrapkey") {
				return false
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"kid": "https://other.vault.azure.net/keys/infisical-key/v1", "value": "AAAA"})
			return true
		}
		_, err := azure.client(testProviders(), nil).Encrypt(ctx, []byte("key"))
		requireAzureError(t, err, http.StatusInternalServerError, "InternalServerError", "returned a response Infisical did not expect", "Try again shortly")
	})

	t.Run("tells a reader when the version that wrapped the blob is gone, naming the KMS and no vault", func(t *testing.T) {
		azure := newFakeAzure(t)
		azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			if !strings.HasSuffix(r.URL.Path, "/unwrapkey") {
				return false
			}
			vaultError(w, http.StatusNotFound, "KeyNotFound", "", "A key with (name/id) infisical-key/v9 was not found in this key vault. "+testAzureSecret)
			return true
		}
		kmsID := uuid.MustParse("6a4f2f0e-7a3c-4c0f-9f57-0f0d1a2b3c4d")
		wrapped, _ := models.NewAzureWrappedKey("v9", []byte("x"))
		_, err := azure.client(testProviders(), &kmsID).Decrypt(ctx, wrapped.Bytes())
		domainErr := requireAzureError(t, err, http.StatusConflict, ExternalKmsRefusedErrorName)
		want := "Azure Key Vault could not unwrap this project's encryption key: the key, or the version of it that wrapped this project's key, was not found in the vault. An organization admin must check the external KMS with ID '6a4f2f0e-7a3c-4c0f-9f57-0f0d1a2b3c4d' under Organization Settings > Encryption. (Azure error KeyNotFound, key version v9, request ID req-123)"
		if domainErr.Message != want {
			t.Fatalf("message = %q", domainErr.Message)
		}
		if strings.Contains(domainErr.Message, testAzureVaultHost) || strings.Contains(domainErr.Message, testAzureKeyName) {
			t.Fatalf("a reader must not be told the vault or key: %q", domainErr.Message)
		}
	})

	t.Run("drops a token the vault rejects, without trying again in the same call", func(t *testing.T) {
		azure := newFakeAzure(t)
		client := azure.client(testProviders(), nil)
		blob, err := client.Encrypt(ctx, []byte("key"))
		if err != nil {
			t.Fatal(err)
		}
		azure.set(func() {
			azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
				if r.Header.Get("Authorization") != "Bearer token-1" {
					return false
				}
				vaultError(w, http.StatusUnauthorized, "Unauthorized", "", "token rejected")
				return true
			}
		})
		_, err = client.Decrypt(ctx, blob)
		requireAzureError(t, err, http.StatusConflict, ExternalKmsRefusedErrorName, "Azure Key Vault rejected Infisical's access token")
		if plaintext, err := client.Decrypt(ctx, blob); err != nil || string(plaintext) != "key" {
			t.Fatalf("expected the next call to sign in again, got %q, %v", plaintext, err)
		}
		if azure.tokensIssued != 2 {
			t.Fatalf("expected two sign-ins, got %d", azure.tokensIssued)
		}
	})

	t.Run("answers with a refused sign-in it holds, without asking Entra again", func(t *testing.T) {
		azure := newFakeAzure(t)
		azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			if !strings.HasSuffix(r.URL.Path, "/token") {
				return false
			}
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error":             "invalid_client",
				"error_description": "AADSTS7000215: Invalid client secret provided. " + testAzureSecret + "\r\nTrace ID: abc",
				"trace_id":          "trace-1",
			})
			return true
		}
		client := azure.client(testProviders(), nil)
		wrapped, _ := models.NewAzureWrappedKey("v1", []byte("x"))
		for range 2 {
			_, err := client.Decrypt(ctx, wrapped.Bytes())
			requireAzureError(t, err, http.StatusConflict, ExternalKmsRefusedErrorName,
				"Microsoft Entra ID rejected the client secret Infisical signs in to Azure with",
				"(Azure error invalid_client / AADSTS7000215, request ID trace-1)")
		}
		if got := len(azure.seen()); got != 1 {
			t.Fatalf("expected one request to Entra, got %d", got)
		}

		// Saving a credential asks Entra again while the refusal is held.
		err := client.ValidateConnection(ctx)
		requireAzureError(t, err, http.StatusBadRequest, "BadRequest",
			"Microsoft Entra ID rejected the client secret of Azure app 'client-1'. Enter the secret's value, not its secret ID.",
			`Azure said: "AADSTS7000215: Invalid client secret provided. [REDACTED]"`)
		if got := len(azure.seen()); got != 2 {
			t.Fatalf("expected a second request to Entra, got %d", got)
		}
	})

	t.Run("tries once more after a 5xx and never after a 429", func(t *testing.T) {
		azure := newFakeAzure(t)
		status := http.StatusServiceUnavailable
		azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			if !strings.HasSuffix(r.URL.Path, "/unwrapkey") {
				return false
			}
			vaultError(w, status, "Throttled", "", "busy")
			return true
		}
		client := azure.client(testProviders(), nil)
		wrapped, _ := models.NewAzureWrappedKey("v1", []byte("x"))
		_, err := client.Decrypt(ctx, wrapped.Bytes())
		requireAzureError(t, err, http.StatusInternalServerError, "InternalServerError", "Azure Key Vault is unavailable")
		if got := len(azure.seen()); got != 3 {
			t.Fatalf("expected a sign-in and two unwraps, got %v", azure.seen())
		}
		azure.set(func() { status = http.StatusTooManyRequests })
		_, err = client.Decrypt(ctx, wrapped.Bytes())
		requireAzureError(t, err, http.StatusInternalServerError, "InternalServerError", "Azure Key Vault is throttling requests to the vault")
		if got := len(azure.seen()); got != 4 {
			t.Fatalf("expected one more unwrap, got %v", azure.seen())
		}
	})

	t.Run("gives up with a gateway timeout when the caller's deadline passes", func(t *testing.T) {
		azure := newFakeAzure(t)
		release := make(chan struct{})
		t.Cleanup(func() { close(release) })
		azure.respond = func(http.ResponseWriter, *http.Request, []byte) bool {
			<-release
			return true
		}
		deadline, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
		defer cancel()
		wrapped, _ := models.NewAzureWrappedKey("v1", []byte("x"))
		_, err := azure.client(testProviders(), nil).Decrypt(deadline, wrapped.Bytes())
		requireAzureError(t, err, http.StatusGatewayTimeout, "GatewayTimeoutError", "Azure did not answer in time")
	})
}

func TestAzureValidateConnection(t *testing.T) {
	ctx := context.Background()

	t.Run("reads the key, wraps 32 bytes and unwraps them with a fresh token", func(t *testing.T) {
		azure := newFakeAzure(t)
		client := azure.client(testProviders(), nil)
		if _, err := client.Encrypt(ctx, []byte("key")); err != nil {
			t.Fatal(err)
		}
		if err := client.ValidateConnection(ctx); err != nil {
			t.Fatal(err)
		}
		got := azure.seen()[3:]
		want := []string{
			"POST /tenant-1/oauth2/v2.0/token",
			"GET /keys/infisical-key?api-version=7.4",
			"POST /keys/infisical-key/wrapkey?api-version=7.4",
			"POST /keys/infisical-key/v1/unwrapkey?api-version=7.4",
		}
		if strings.Join(got, "\n") != strings.Join(want, "\n") {
			t.Fatalf("requests:\n%s", strings.Join(got, "\n"))
		}
		if azure.authorizations[4] != "Bearer token-2" {
			t.Fatalf("expected the fresh token, got %q", azure.authorizations[4])
		}
	})

	keyAnswers := func(bundle map[string]any) func(http.ResponseWriter, *http.Request, []byte) bool {
		return func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			if r.Method != http.MethodGet {
				return false
			}
			_ = json.NewEncoder(w).Encode(bundle)
			return true
		}
	}
	refusals := []struct {
		name    string
		bundle  map[string]any
		message string
	}{
		{"a key that is not RSA", map[string]any{"key": map[string]any{"kty": "EC"}},
			"Key 'infisical-key' in Azure Key Vault 'my-vault.vault.azure.net' is not an RSA key. Use an RSA or RSA-HSM key of 2048 bits or more."},
		{"a key that belongs to a certificate", map[string]any{"key": map[string]any{"kty": "RSA"}, "managed": true},
			"Key 'infisical-key' in Azure Key Vault 'my-vault.vault.azure.net' belongs to a certificate, which replaces it on renewal. Create a key for Infisical instead."},
		{"a disabled key", map[string]any{"attributes": map[string]any{"enabled": false}},
			"The current version of key 'infisical-key' in Azure Key Vault 'my-vault.vault.azure.net' is disabled. Enable it, or create a new version."},
		{"a key that may not unwrap", map[string]any{"key": map[string]any{"kty": "RSA-HSM", "key_ops": []string{"wrapKey"}}},
			"Key 'infisical-key' in Azure Key Vault 'my-vault.vault.azure.net' does not permit the wrapKey and unwrapKey operations. Add both to the key's permitted operations."},
	}
	for _, refusal := range refusals {
		t.Run("refuses "+refusal.name, func(t *testing.T) {
			azure := newFakeAzure(t)
			azure.respond = keyAnswers(refusal.bundle)
			err := azure.client(testProviders(), nil).ValidateConnection(ctx)
			domainErr := requireAzureError(t, err, http.StatusBadRequest, "BadRequest")
			if domainErr.Message != refusal.message {
				t.Fatalf("message = %q", domainErr.Message)
			}
		})
	}

	t.Run("lets the round trip decide when the app may not read the key", func(t *testing.T) {
		azure := newFakeAzure(t)
		azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			if r.Method != http.MethodGet {
				return false
			}
			vaultError(w, http.StatusForbidden, "Forbidden", "ForbiddenByRbac", "no read")
			return true
		}
		if err := azure.client(testProviders(), nil).ValidateConnection(ctx); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("refuses a vault whose firewall blocks Infisical", func(t *testing.T) {
		azure := newFakeAzure(t)
		azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			if r.Method != http.MethodGet {
				return false
			}
			vaultError(w, http.StatusForbidden, "Forbidden", "ForbiddenByFirewall", "Client address is not authorized")
			return true
		}
		err := azure.client(testProviders(), nil).ValidateConnection(ctx)
		requireAzureError(t, err, http.StatusBadRequest, "BadRequest",
			"The firewall of Azure Key Vault 'my-vault.vault.azure.net' blocked Infisical.", `Azure said: "Client address is not authorized"`)
	})

	t.Run("takes the day a version expired from the key", func(t *testing.T) {
		azure := newFakeAzure(t)
		azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			switch {
			case r.Method == http.MethodGet:
				_ = json.NewEncoder(w).Encode(map[string]any{"attributes": map[string]any{"enabled": true, "exp": 1704067200}})
			case strings.HasSuffix(r.URL.Path, "/wrapkey"):
				vaultError(w, http.StatusForbidden, "Forbidden", "KeyExpired", "expired")
			default:
				return false
			}
			return true
		}
		err := azure.client(testProviders(), nil).ValidateConnection(ctx)
		requireAzureError(t, err, http.StatusBadRequest, "BadRequest",
			"The current version of key 'infisical-key' in Azure Key Vault 'my-vault.vault.azure.net' expired on 2024-01-01, and Azure Key Vault does not wrap with an expired version.")
	})

	t.Run("refuses a vault that unwraps its own ciphertext to other bytes", func(t *testing.T) {
		azure := newFakeAzure(t)
		azure.respond = func(w http.ResponseWriter, r *http.Request, _ []byte) bool {
			if !strings.HasSuffix(r.URL.Path, "/unwrapkey") {
				return false
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"value": "AAAA"})
			return true
		}
		err := azure.client(testProviders(), nil).ValidateConnection(ctx)
		requireAzureError(t, err, http.StatusInternalServerError, "InternalServerError", "returned a response Infisical did not expect.")
	})
}

func TestAzureValidateUnwrap(t *testing.T) {
	ctx := context.Background()
	blob := func(version string) []byte {
		wrapped, _ := models.NewAzureWrappedKey(version, []byte(version+":data-key"))
		return wrapped.Bytes()
	}

	t.Run("unwraps one blob per key version with one fresh token", func(t *testing.T) {
		azure := newFakeAzure(t)
		err := azure.client(testProviders(), nil).ValidateUnwrap(ctx, [][]byte{blob("v1"), blob("v2"), blob("v1")})
		if err != nil {
			t.Fatal(err)
		}
		want := []string{
			"POST /tenant-1/oauth2/v2.0/token",
			"POST /keys/infisical-key/v1/unwrapkey?api-version=7.4",
			"POST /keys/infisical-key/v2/unwrapkey?api-version=7.4",
		}
		if got := azure.seen(); strings.Join(got, "\n") != strings.Join(want, "\n") {
			t.Fatalf("requests:\n%s", strings.Join(got, "\n"))
		}
	})

	t.Run("refuses a vault that holds another key under the same name, saying a project key was being opened", func(t *testing.T) {
		azure := newFakeAzure(t)
		wrapped, _ := models.NewAzureWrappedKey("v1", []byte("v7:data-key"))
		err := azure.client(testProviders(), nil).ValidateUnwrap(ctx, [][]byte{wrapped.Bytes()})
		domainErr := requireAzureError(t, err, http.StatusBadRequest, "BadRequest")
		want := "Azure Key Vault 'my-vault.vault.azure.net' could not unwrap with version 'v1' of key 'infisical-key': that version did not wrap this data, so the vault may hold a different key under this name. Infisical checked this by opening the key of a project that already uses this KMS, which this configuration must be able to do. If the vault changed, restore the original key into it from a backup. Azure said: \"Decryption failed\""
		if domainErr.Message != want {
			t.Fatalf("message = %q", domainErr.Message)
		}
	})

	t.Run("refuses a blob that is not an Azure blob without calling out", func(t *testing.T) {
		azure := newFakeAzure(t)
		err := azure.client(testProviders(), nil).ValidateUnwrap(ctx, [][]byte{blob("v1"), []byte("junk")})
		requireAzureError(t, err, http.StatusBadRequest, "BadRequest", "was not wrapped by Azure Key Vault")
		if len(azure.seen()) != 0 {
			t.Fatalf("expected no requests, got %v", azure.seen())
		}
	})
}
