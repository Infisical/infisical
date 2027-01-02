package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestStatusOnly(t *testing.T) {
	served := 0
	handler := statusOnly(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		served++
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/status", nil))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, 1, served)

	for _, req := range []*http.Request{
		httptest.NewRequest(http.MethodGet, "/api/v1/projects?type=all", nil),
		httptest.NewRequest(http.MethodPost, "/api/status", nil),
		httptest.NewRequest(http.MethodGet, "/", nil),
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		require.Equal(t, http.StatusNotFound, rec.Code, req.URL.Path)
		require.Contains(t, rec.Body.String(), `"error":"Not Found"`)
	}
	require.Equal(t, 1, served)

	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/projects?type=all", nil))
	require.Contains(t, rec.Body.String(), `"message":"Route GET:/api/v1/projects?type=all not found"`)
}

func TestRunModeRoutes(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	request := func(h http.Handler) int {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/anything", nil))
		return rec.Code
	}

	t.Setenv("INFISICAL_RUN_MODES", "")
	handler, err := runModeRoutes(next)
	require.NoError(t, err)
	require.Equal(t, http.StatusNoContent, request(handler))

	t.Setenv("INFISICAL_RUN_MODES", "general-workers,secret-scanning")
	handler, err = runModeRoutes(next)
	require.NoError(t, err)
	require.Equal(t, http.StatusNotFound, request(handler))

	t.Setenv("INFISICAL_RUN_MODES", "cron")
	_, err = runModeRoutes(next)
	require.Error(t, err)
}
