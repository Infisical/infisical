package middlewares

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestForwardWritesToPrimary_ProxiesApiWritesByteForByte(t *testing.T) {
	var gotMethod, gotURL, gotBody, gotContentType, gotAuth string
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		gotMethod, gotURL, gotBody = r.Method, r.URL.RequestURI(), string(body)
		gotContentType, gotAuth = r.Header.Get("Content-Type"), r.Header.Get("Authorization")
		w.Header().Set("X-From", "primary")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer primary.Close()

	localCalls := 0
	forward, err := ForwardWritesToPrimary(slog.New(slog.NewTextHandler(io.Discard, nil)), primary.URL, nil)
	require.NoError(t, err)
	h := forward(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { localCalls++ }))

	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/sso/saml2/callback?x=1", strings.NewReader("SAMLResponse=a%2Bb&RelayState=z"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Authorization", "Bearer token")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	require.Equal(t, http.StatusCreated, rec.Code)
	require.Equal(t, "primary", rec.Header().Get("X-From"))
	require.JSONEq(t, `{"ok":true}`, rec.Body.String())
	require.Equal(t, "POST", gotMethod)
	require.Equal(t, "/api/v1/sso/saml2/callback?x=1", gotURL)
	require.Equal(t, "SAMLResponse=a%2Bb&RelayState=z", gotBody)
	require.Equal(t, "application/x-www-form-urlencoded", gotContentType)
	require.Equal(t, "Bearer token", gotAuth)
	require.Zero(t, localCalls)
}

func TestForwardWritesToPrimary_ServesReadsAndNonApiWritesLocally(t *testing.T) {
	forward, err := ForwardWritesToPrimary(slog.New(slog.NewTextHandler(io.Discard, nil)), "http://primary.invalid", nil)
	require.NoError(t, err)
	localCalls := 0
	h := forward(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { localCalls++ }))
	for _, c := range []struct{ method, target string }{
		{http.MethodGet, "/api/v1/projects"},
		{http.MethodHead, "/api/v1/projects"},
		{http.MethodPost, "/scim/v2/Users"},
	} {
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(t.Context(), c.method, c.target, http.NoBody))
	}
	require.Equal(t, 3, localCalls)
}

func TestForwardWritesToPrimary_UnreachablePrimaryIsAnError(t *testing.T) {
	var gotErr error
	forward, err := ForwardWritesToPrimary(slog.New(slog.NewTextHandler(io.Discard, nil)), "http://127.0.0.1:1",
		func(w http.ResponseWriter, _ *http.Request, err error) {
			gotErr = err
			w.WriteHeader(http.StatusInternalServerError)
		})
	require.NoError(t, err)
	rec := httptest.NewRecorder()
	forward(http.NotFoundHandler()).ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodDelete, "/api/v1/x", http.NoBody))
	require.Equal(t, http.StatusInternalServerError, rec.Code)
	require.Error(t, gotErr)
}

func TestForwardWritesToPrimary_RejectsARelativeURL(t *testing.T) {
	_, err := ForwardWritesToPrimary(nil, "primary", nil)
	require.Error(t, err)
}
