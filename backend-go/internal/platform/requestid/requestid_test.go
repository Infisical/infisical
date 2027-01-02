package requestid

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestOriginPrefix_Deployments(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name             string
		isInfisicalCloud bool
		internalRegion   string
		want             string
	}{
		{name: "us cloud", isInfisicalCloud: true, internalRegion: "us", want: "req-us-"},
		{name: "eu cloud", isInfisicalCloud: true, internalRegion: "eu", want: "req-eu-"},
		{name: "cloud without region defaults to us", isInfisicalCloud: true, internalRegion: "", want: "req-us-"},
		{name: "self-hosted", isInfisicalCloud: false, internalRegion: "", want: "req-"},
		{name: "self-hosted ignores region", isInfisicalCloud: false, internalRegion: "eu", want: "req-"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			assert.Equal(t, tt.want, OriginPrefix(tt.isInfisicalCloud, tt.internalRegion))
		})
	}
}

func TestMiddleware_GeneratesPrefixedID(t *testing.T) {
	t.Parallel()

	var ctxID string
	handler := Middleware("req-eu-")(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		ctxID = FromContext(r.Context())
	}))

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", http.NoBody))

	assert.Regexp(t, "^req-eu-[A-Za-z0-9]{14}$", ctxID)
	assert.Empty(t, rec.Header().Get("X-Request-Id"))
}

func TestMiddleware_IgnoresClientSentID(t *testing.T) {
	t.Parallel()

	var ctxID string
	handler := Middleware("req-")(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		ctxID = FromContext(r.Context())
	}))

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", http.NoBody)
	req.Header.Set("X-Request-Id", "req-chosenbyclient")
	req.Header.Set("Request-Id", "req-chosenbyclient")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	assert.Regexp(t, "^req-[A-Za-z0-9]{14}$", ctxID)
	assert.Empty(t, rec.Header().Get("X-Request-Id"))
}
