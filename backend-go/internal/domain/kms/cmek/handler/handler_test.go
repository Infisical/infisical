package handler_test

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/kms/cmek/handler"
	"github.com/infisical/api/internal/domain/kms/cmek/service"
	cmektest "github.com/infisical/api/internal/domain/kms/cmek/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const projectID = "3f1c7c1e-5a55-4b0e-9d0b-6f2f0f6f7a11"

type auditRecorder struct{ events []auditlog.Event }

func (a *auditRecorder) RecordOrFail(_ context.Context, _ *auth.Identity, in *auditlog.RecordInput) error {
	a.events = append(a.events, in.Event)
	return nil
}

type telemetryRecorder struct{ events []string }

func (t *telemetryRecorder) Record(_ context.Context, event string, _ map[string]any) {
	t.events = append(t.events, event)
}

type harness struct {
	mux       *chi.Mux
	keys      *cmektest.FakeKeys
	audit     *auditRecorder
	telemetry *telemetryRecorder
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := &harness{keys: cmektest.NewFakeKeys(), audit: &auditRecorder{}, telemetry: &telemetryRecorder{}}
	svc := service.New(t.Context(), logger, &service.Deps{
		Reader: h.keys, Writer: h.keys, Crypto: h.keys,
		Permission: &cmektest.FakePermission{ByProject: map[string]cmektest.Actions{projectID: cmektest.AllActions}},
		Plan:       cmektest.FakePlan{}, JWKSCache: cmektest.NewFakeCache(),
		JWKSCacheKey: func(id string) string { return "jwks:" + id }, JWKSCacheTTL: time.Minute,
	})
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	ew := httpx.NewErrorWriter(logger)
	h.mux = chi.NewRouter()
	r := route.NewRouter(h.mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if req.Header.Get("Authorization") == "" {
						ew.Write(w, req, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, nil)
	r.Route("/api/v1/kms", handler.New(svc, h.audit, h.telemetry, "https://app.example.com").Register)
	return h
}

func (h *harness) send(method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "/api/v1/kms"+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}

func (h *harness) do(t *testing.T, method, path, body string) (int, map[string]any) {
	t.Helper()
	rec := h.send(method, path, body, map[string]string{"Authorization": "Bearer x"})
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func (h *harness) createKey(t *testing.T, body string) map[string]any {
	t.Helper()
	status, out := h.do(t, http.MethodPost, "/keys", body)
	require.Equal(t, http.StatusOK, status, out)
	return out["key"].(map[string]any)
}

func b64(value string) string { return base64.StdEncoding.EncodeToString([]byte(value)) }

func TestCreateKey_DefaultsAndWireShape(t *testing.T) {
	h := newHarness(t)
	key := h.createKey(t, `{"projectId":"`+projectID+`","name":" orders "}`)

	assert.Equal(t, "orders", key["name"])
	assert.Equal(t, "encrypt-decrypt", key["keyUsage"])
	assert.Equal(t, "aes-256-gcm", key["algorithm"])
	assert.Equal(t, "aes-256-gcm", key["encryptionAlgorithm"])
	assert.Equal(t, true, key["isExportable"])
	assert.Equal(t, false, key["hasDeleteProtection"])
	assert.Equal(t, float64(1), key["version"])
	for _, nullable := range []string{"description", "kmipMetadata", "kid", "jwksUrl"} {
		value, present := key[nullable]
		assert.True(t, present, nullable)
		assert.Nil(t, value, nullable)
	}
	assert.NotContains(t, key, "isReserved")

	require.Len(t, h.audit.events, 1)
	assert.Equal(t, auditlog.EventTypeCreateCmek, h.audit.events[0].Type)
	assert.Equal(t, []string{handler.TelemetryCmekCreated}, h.telemetry.events)
}

func TestCreateKey_DeprecatedAlgorithmAliasAndPublishing(t *testing.T) {
	h := newHarness(t)
	key := h.createKey(t, `{"projectId":"`+projectID+`","name":"signer","keyUsage":"sign-verify","encryptionAlgorithm":"ED25519","isPublicKeyPublished":true}`)
	id := key["id"].(string)
	assert.Equal(t, "ED25519", key["algorithm"])
	assert.Equal(t, id+":v1", key["kid"])
	assert.Equal(t, "https://app.example.com/api/v1/kms/keys/"+id+"/jwks.json", key["jwksUrl"])
}

func TestCreateKey_Rejections(t *testing.T) {
	h := newHarness(t)
	cases := []struct{ body, message string }{
		{`{"projectId":"p","name":"Not A Slug"}`, "Name field can only contain lowercase letters, numbers, and hyphens"},
		{`{"projectId":"p","name":""}`, "Name field must be at least 1 lowercase character"},
		{`{"projectId":"p","name":"` + strings.Repeat("a", 33) + `"}`, "Name field must be at most 32 lowercase characters"},
		{`{"projectId":"p","name":"k","algorithm":"RSA_4096"}`, "algorithm must be a valid symmetric encryption algorithm. Valid options are: aes-256-gcm, aes-128-gcm"},
		{`{"projectId":"p","name":"k","keyUsage":"encapsulate-decapsulate","algorithm":"aes-256-gcm"}`, "algorithm must be a valid KEM algorithm. Valid options are: ML_KEM_512, ML_KEM_768, ML_KEM_1024"},
		{`{"projectId":"p","name":"k","keyUsage":"generate-verify-mac"}`, "algorithm must be a valid HMAC algorithm. Valid options are: HMAC_SHA_1, HMAC_SHA_224, HMAC_SHA_256, HMAC_SHA_384, HMAC_SHA_512"},
	}
	for _, tc := range cases {
		status, out := h.do(t, http.MethodPost, "/keys", tc.body)
		assert.Equal(t, http.StatusUnprocessableEntity, status, tc.body)
		assert.Equal(t, "ValidationFailure", out["error"])
		assert.Contains(t, mustJSON(t, out["message"]), tc.message)
	}
	assert.Empty(t, h.keys.Snapshot())
	assert.Empty(t, h.audit.events)

	rec := h.send(http.MethodPost, "/keys", `{"projectId":"p","name":"k"}`, nil)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	require.NoError(t, err)
	return string(raw)
}

func TestEncryptDecrypt_RoundTripAndPayloadRules(t *testing.T) {
	h := newHarness(t)
	id := h.createKey(t, `{"projectId":"`+projectID+`","name":"orders"}`)["id"].(string)

	status, out := h.do(t, http.MethodPost, "/keys/"+id+"/encrypt", `{"plaintext":"`+b64("hello")+`"}`)
	require.Equal(t, http.StatusOK, status, out)
	status, out = h.do(t, http.MethodPost, "/keys/"+id+"/decrypt", `{"ciphertext":"`+out["ciphertext"].(string)+`"}`)
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, b64("hello"), out["plaintext"])
	assert.Equal(t, []string{handler.TelemetryCmekCreated, handler.TelemetryCmekEncrypt, handler.TelemetryCmekDecrypt}, h.telemetry.events)

	status, out = h.do(t, http.MethodPost, "/keys/"+id+"/encrypt", `{"plaintext":"not base64!"}`)
	assert.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Contains(t, mustJSON(t, out["message"]), "data must be base64 encoded")

	status, out = h.do(t, http.MethodPost, "/keys/"+id+"/decrypt", `{"ciphertext":"`+b64("tampered")+`"}`)
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "The ciphertext could not be decrypted with this key. Check that it was encrypted with this key and has not been modified.", out["message"])

	// A maximum-size payload is about 1.4 MiB of base64, above the default body limit but inside this route's.
	large := base64.StdEncoding.EncodeToString(make([]byte, 1024*1024))
	status, _ = h.do(t, http.MethodPost, "/keys/"+id+"/encrypt", `{"plaintext":"`+large+`"}`)
	assert.Equal(t, http.StatusOK, status)
	tooLarge := base64.StdEncoding.EncodeToString(make([]byte, 1024*1024+1))
	status, out = h.do(t, http.MethodPost, "/keys/"+id+"/encrypt", `{"plaintext":"`+tooLarge+`"}`)
	assert.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Contains(t, mustJSON(t, out["message"]), "data cannot exceed 1048576 bytes")
}

func TestUpdateKey_NeedsAField(t *testing.T) {
	h := newHarness(t)
	id := h.createKey(t, `{"projectId":"`+projectID+`","name":"orders"}`)["id"].(string)
	before := h.keys.Snapshot()

	status, out := h.do(t, http.MethodPatch, "/keys/"+id, `{}`)
	assert.Equal(t, http.StatusUnprocessableEntity, status)
	assert.Contains(t, mustJSON(t, out["message"]), "At least one field is required")
	assert.Equal(t, before, h.keys.Snapshot())

	status, out = h.do(t, http.MethodPatch, "/keys/"+id, `{"isDisabled":true}`)
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, true, out["key"].(map[string]any)["isDisabled"])

	status, out = h.do(t, http.MethodGet, "/keys?projectId="+projectID, "")
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, float64(1), out["totalCount"])
	status, _ = h.do(t, http.MethodGet, "/keys?projectId="+projectID+"&limit=101", "")
	assert.Equal(t, http.StatusUnprocessableEntity, status)
}

func TestPublicJWKS_IsAnonymousCachedAndConditional(t *testing.T) {
	h := newHarness(t)
	publicKey, _, err := ed25519.GenerateKey(rand.Reader)
	require.NoError(t, err)
	h.keys.PublicKeyDER, err = x509.MarshalPKIXPublicKey(publicKey)
	require.NoError(t, err)
	key := h.createKey(t, `{"projectId":"`+projectID+`","name":"signer","keyUsage":"sign-verify","algorithm":"ED25519","isPublicKeyPublished":true}`)
	id := key["id"].(string)

	rec := h.send(http.MethodGet, "/keys/"+id+"/jwks.json", "", nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, "public, max-age=300", rec.Header().Get("Cache-Control"))
	etag := rec.Header().Get("ETag")
	require.NotEmpty(t, etag)
	assert.Contains(t, rec.Body.String(), `{"keys":[{"kty":"OKP","use":"sig","kid":"`+id+`:v1","alg":"EdDSA","crv":"Ed25519","x":"`)

	rec = h.send(http.MethodGet, "/keys/"+id+"/jwks.json", "", map[string]string{"If-None-Match": `"other", ` + etag})
	assert.Equal(t, http.StatusNotModified, rec.Code)
	assert.Empty(t, rec.Body.String())

	unpublished := h.createKey(t, `{"projectId":"`+projectID+`","name":"private","keyUsage":"sign-verify","algorithm":"ED25519"}`)["id"].(string)
	for _, missing := range []string{unpublished, uuid.NewString()} {
		rec = h.send(http.MethodGet, "/keys/"+missing+"/jwks.json", "", nil)
		assert.Equal(t, http.StatusNotFound, rec.Code)
		assert.Contains(t, rec.Body.String(), "KMS key with ID '"+missing+"' not found")
	}
}

func TestBulkImport_ReportsEachEntry(t *testing.T) {
	h := newHarness(t)
	h.createKey(t, `{"projectId":"`+projectID+`","name":"taken"}`)

	status, out := h.do(t, http.MethodPost, "/keys/bulk-import", `{"projectId":"`+projectID+`","keys":[
		{"name":"fresh","keyUsage":"encrypt-decrypt","algorithm":"aes-256-gcm","keyMaterial":"`+b64("k")+`"},
		{"name":"taken","keyUsage":"encrypt-decrypt","encryptionAlgorithm":"aes-256-gcm","keyMaterial":"`+b64("k")+`"}]}`)
	require.Equal(t, http.StatusOK, status, out)
	assert.Len(t, out["keys"], 1)
	assert.Equal(t, `[{"message":"A key with the name \"taken\" already exists in this project","name":"taken"}]`, mustJSON(t, out["errors"]))

	for body, message := range map[string]string{
		`{"name":"a","keyUsage":"encrypt-decrypt","keyMaterial":"` + b64("k") + `"}`:                       "algorithm is required",
		`{"name":"a","keyUsage":"sign-verify","algorithm":"aes-256-gcm","keyMaterial":"` + b64("k") + `"}`: "algorithm must be an asymmetric algorithm for sign-verify keys",
		`{"name":"a","keyUsage":"encrypt-decrypt","algorithm":"aes-256-gcm","keyMaterial":"***"}`:          "keyMaterial must be base64 encoded",
	} {
		status, out = h.do(t, http.MethodPost, "/keys/bulk-import", `{"projectId":"`+projectID+`","keys":[`+body+`]}`)
		assert.Equal(t, http.StatusUnprocessableEntity, status, body)
		assert.Contains(t, mustJSON(t, out["message"]), message)
	}
	status, _ = h.do(t, http.MethodPost, "/keys/bulk-import", `{"projectId":"`+projectID+`","keys":[]}`)
	assert.Equal(t, http.StatusUnprocessableEntity, status)
}
