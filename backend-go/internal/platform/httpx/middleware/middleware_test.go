package middlewares

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/httpx/reqctx"
)

func serve(handler http.Handler, method, target string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequestWithContext(context.Background(), method, target, http.NoBody)
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func jsonHandler(body string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = w.Write([]byte(body))
	})
}

func TestCORS_AllowedOriginListReflectsOnlyListedOrigins(t *testing.T) {
	h := CORS(&CORSConfig{AllowedOrigins: []string{"https://a.example", "https://app.example"}})(jsonHandler("{}"))

	rec := serve(h, "GET", "/", map[string]string{"Origin": "https://a.example"})
	require.Equal(t, "https://a.example", rec.Header().Get("Access-Control-Allow-Origin"))
	require.Equal(t, "true", rec.Header().Get("Access-Control-Allow-Credentials"))
	require.Equal(t, "Origin", rec.Header().Get("Vary"))

	rec = serve(h, "GET", "/", map[string]string{"Origin": "https://evil.example"})
	require.Empty(t, rec.Header().Get("Access-Control-Allow-Origin"))
	require.Equal(t, http.StatusOK, rec.Code)
}

func TestCORS_SiteURLOnlyIsSentAsFixedOrigin(t *testing.T) {
	h := CORS(&CORSConfig{SiteURL: "https://app.example"})(jsonHandler("{}"))
	rec := serve(h, "GET", "/", map[string]string{"Origin": "https://evil.example"})
	require.Equal(t, "https://app.example", rec.Header().Get("Access-Control-Allow-Origin"))
	require.Empty(t, rec.Header().Get("Vary"))
}

func TestCORS_NoConfigReflectsRequestOrigin(t *testing.T) {
	h := CORS(&CORSConfig{})(jsonHandler("{}"))
	rec := serve(h, "GET", "/", map[string]string{"Origin": "https://any.example"})
	require.Equal(t, "https://any.example", rec.Header().Get("Access-Control-Allow-Origin"))
	rec = serve(h, "GET", "/", nil)
	require.Empty(t, rec.Header().Get("Access-Control-Allow-Origin"))
}

func TestCORS_Preflight(t *testing.T) {
	called := false
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true })
	h := CORS(&CORSConfig{})(next)

	rec := serve(h, "OPTIONS", "/api/v1/x", map[string]string{
		"Origin": "https://a.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type",
	})
	require.Equal(t, http.StatusNoContent, rec.Code)
	require.Equal(t, "GET,HEAD,POST", rec.Header().Get("Access-Control-Allow-Methods"))
	require.Equal(t, "authorization,content-type", rec.Header().Get("Access-Control-Allow-Headers"))
	require.Equal(t, []string{"Origin", "Access-Control-Request-Headers"}, rec.Header().Values("Vary"))
	require.False(t, called)

	h = CORS(&CORSConfig{AllowedHeaders: []string{"Authorization", "X-Custom"}})(next)
	rec = serve(h, "OPTIONS", "/", map[string]string{"Origin": "https://a.example", "Access-Control-Request-Method": "POST"})
	require.Equal(t, "Authorization, X-Custom", rec.Header().Get("Access-Control-Allow-Headers"))
}

func TestCORS_PreflightWithoutRequiredHeadersIsRejected(t *testing.T) {
	called := false
	h := CORS(&CORSConfig{})(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true }))
	rec := serve(h, "OPTIONS", "/", map[string]string{"Origin": "https://a.example"})
	require.Equal(t, http.StatusBadRequest, rec.Code)
	require.Equal(t, "Invalid Preflight Request", rec.Body.String())
	require.False(t, called)
}

func TestResponsePolicyHeaders_ChosenByContentType(t *testing.T) {
	for contentType, want := range map[string]string{
		"application/json; charset=utf-8": apiContentSecurityPolicy,
		"":                                apiContentSecurityPolicy,
		"Text/HTML; charset=utf-8":        documentContentSecurityPolicy,
		"image/svg+xml":                   svgContentSecurityPolicy,
	} {
		h := ResponsePolicyHeaders(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if contentType != "" {
				w.Header().Set("Content-Type", contentType)
			}
			w.WriteHeader(http.StatusCreated)
		}))
		rec := serve(h, "GET", "/", nil)
		require.Equal(t, http.StatusCreated, rec.Code)
		require.Equal(t, want, rec.Header().Get("Content-Security-Policy"), contentType)
		require.Equal(t, permissionsPolicy, rec.Header().Get("Permissions-Policy"))
	}
}

func TestResponsePolicyHeaders_KeepsHandlerValuesAndSkips304(t *testing.T) {
	h := ResponsePolicyHeaders(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'")
		_, _ = w.Write([]byte("x"))
	}))
	rec := serve(h, "GET", "/", nil)
	require.Equal(t, "default-src 'self'", rec.Header().Get("Content-Security-Policy"))

	h = ResponsePolicyHeaders(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNotModified) }))
	rec = serve(h, "GET", "/", nil)
	require.Empty(t, rec.Header().Get("Content-Security-Policy"))
	require.Empty(t, rec.Header().Get("Permissions-Policy"))
}

func TestETag_AddsStrongSha1TagAndAnswers304(t *testing.T) {
	h := ResponsePolicyHeaders(ETag(jsonHandler(`{"a":1}`)))
	rec := serve(h, "GET", "/", nil)
	// base64(sha1(`{"a":1}`)), what @fastify/etag produces for the same payload.
	const want = `"n4nHQM60bXQYySSnisV5QdXpZSA="`
	require.Equal(t, want, rec.Header().Get("Etag"))
	require.Equal(t, `{"a":1}`, rec.Body.String())
	require.Equal(t, "7", rec.Header().Get("Content-Length"))

	for _, ifNoneMatch := range []string{want, "W/" + want} {
		rec = serve(h, "GET", "/", map[string]string{"If-None-Match": ifNoneMatch})
		require.Equal(t, http.StatusNotModified, rec.Code)
		require.Empty(t, rec.Body.String())
		require.Empty(t, rec.Header().Get("Content-Type"))
		require.Empty(t, rec.Header().Get("Content-Security-Policy"))
	}

	rec = serve(h, "GET", "/", map[string]string{"If-None-Match": `"other"`})
	require.Equal(t, http.StatusOK, rec.Code)
}

func TestETag_KeepsHandlerTagAndSkipsEmptyAndStreamedBodies(t *testing.T) {
	h := ETag(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("ETag", `"custom"`)
		_, _ = w.Write([]byte("x"))
	}))
	require.Equal(t, `"custom"`, serve(h, "GET", "/", nil).Header().Get("Etag"))
	require.Equal(t, http.StatusNotModified, serve(h, "GET", "/", map[string]string{"If-None-Match": `"custom"`}).Code)

	h = ETag(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	rec := serve(h, "DELETE", "/", nil)
	require.Equal(t, http.StatusNoContent, rec.Code)
	require.Empty(t, rec.Header().Get("Etag"))

	h = ETag(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: 1\n\n"))
		w.(http.Flusher).Flush()
		_, _ = w.Write([]byte("data: 2\n\n"))
	}))
	rec = serve(h, "GET", "/", nil)
	require.True(t, rec.Flushed)
	require.Equal(t, "data: 1\n\ndata: 2\n\n", rec.Body.String())
	require.Empty(t, rec.Header().Get("Etag"))
}

func TestMaintenanceMode_BlocksWritesOnly(t *testing.T) {
	reached := 0
	writeError := func(w http.ResponseWriter, _ *http.Request, err error) {
		require.EqualError(t, err, "Infisical is in maintenance mode. Please try again later.")
		w.WriteHeader(http.StatusInternalServerError)
	}
	h := MaintenanceMode(writeError)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached++ }))

	allowed := [][2]string{
		{"GET", "/api/v1/projects"},
		{"POST", "/api/v1/auth/universal-auth/login"},
		{"POST", "/api/v1/auth/token/renew"},
		{"POST", "/api/v1/auth/checkAuth"},
	}
	for _, c := range allowed {
		require.Equal(t, http.StatusOK, serve(h, c[0], c[1], nil).Code, c)
	}
	require.Equal(t, len(allowed), reached)

	for _, c := range [][2]string{{"POST", "/api/v1/projects"}, {"DELETE", "/api/v1/auth/token/renew"}, {"PATCH", "/api/v4/secrets/A"}, {"POST", "/api/v1/auth/token/renew?x=1"}} {
		require.Equal(t, http.StatusInternalServerError, serve(h, c[0], c[1], nil).Code, c)
	}
	require.Equal(t, len(allowed), reached)
}

func TestNotFound_Body(t *testing.T) {
	rec := serve(http.HandlerFunc(NotFound), "POST", "/api/v9/nope?x=1", nil)
	require.Equal(t, http.StatusNotFound, rec.Code)
	require.JSONEq(t, `{"reqId":"","statusCode":404,"message":"Route POST:/api/v9/nope?x=1 not found","error":"Not Found","documentationUrl":"https://infisical.com/docs/api-reference"}`, rec.Body.String())
}

func realIPOf(t *testing.T, trusted, remoteAddr string, headers map[string]string) string {
	t.Helper()
	prefixes, err := ParseTrustedProxies(trusted)
	require.NoError(t, err)
	var got reqctx.Client
	h := RealIP(prefixes)(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got = reqctx.ClientFrom(r.Context()) }))
	req := httptest.NewRequestWithContext(t.Context(), "GET", "/", http.NoBody)
	req.RemoteAddr = remoteAddr
	req.Header.Set("User-Agent", "cli")
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	h.ServeHTTP(httptest.NewRecorder(), req)
	require.Equal(t, "cli", got.UserAgent)
	return got.IP
}

func TestRealIP_LegacyModeBelievesForwardingHeadersInOrder(t *testing.T) {
	require.Equal(t, "10.0.0.9", realIPOf(t, "", "10.0.0.9:1234", nil))
	require.Equal(t, "1.1.1.1", realIPOf(t, "", "10.0.0.9:1234", map[string]string{"X-Forwarded-For": "1.1.1.1, 2.2.2.2"}))
	require.Equal(t, "3.3.3.3", realIPOf(t, "", "10.0.0.9:1234", map[string]string{"X-Forwarded-For": "1.1.1.1", "CF-Connecting-IP": "3.3.3.3"}))
	require.Equal(t, "4.4.4.4", realIPOf(t, "", "10.0.0.9:1234", map[string]string{"X-Real-IP": "4.4.4.4"}))
	require.Equal(t, "::1", realIPOf(t, "", "[::1]:1234", nil))
}

func TestRealIP_TrustedProxiesIgnoreSpoofedHeaders(t *testing.T) {
	const trusted = "10.0.0.0/8, 192.168.1.1"
	// An untrusted socket cannot name anyone else.
	require.Equal(t, "8.8.8.8", realIPOf(t, trusted, "8.8.8.8:1", map[string]string{"X-Forwarded-For": "1.1.1.1", "CF-Connecting-IP": "3.3.3.3"}))
	// The nearest untrusted hop wins; a client-supplied left-most entry is ignored.
	require.Equal(t, "2.2.2.2", realIPOf(t, trusted, "10.0.0.1:1", map[string]string{"X-Forwarded-For": "6.6.6.6, 2.2.2.2, 192.168.1.1"}))
	require.Equal(t, "10.0.0.7", realIPOf(t, trusted, "10.0.0.1:1", map[string]string{"X-Forwarded-For": "10.0.0.7"}))
	require.Equal(t, "10.0.0.1", realIPOf(t, trusted, "10.0.0.1:1", nil))
}

func TestParseTrustedProxies_RejectsGarbage(t *testing.T) {
	_, err := ParseTrustedProxies("10.0.0.0/8,nope")
	require.Error(t, err)
}
