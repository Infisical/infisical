package responseheaders_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func withHeader(name, value string) api.RequestEditorFn {
	return func(_ context.Context, req *http.Request) error {
		req.Header.Set(name, value)
		return nil
	}
}

func TestResponseHeaders_SecurityHeaders(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should tell a browser not to sniff, frame or leak the referrer of an API response", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Anonymous(t).GetInstanceStatusWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, res.StatusCode())
		header := res.HTTPResponse.Header
		require.Equal(t, "nosniff", header.Get("X-Content-Type-Options"))
		require.Equal(t, "SAMEORIGIN", header.Get("X-Frame-Options"))
		require.Equal(t, "no-referrer", header.Get("Referrer-Policy"))
		require.Equal(t, "off", header.Get("X-DNS-Prefetch-Control"))
		require.Equal(t, "max-age=31536000; includeSubDomains", header.Get("Strict-Transport-Security"))
		require.Empty(t, header.Get("X-Powered-By"))
	})
}

func refusedRequestID(t *testing.T, res *api.ListOrganizationsResponse) string {
	t.Helper()
	require.Equal(t, http.StatusUnauthorized, res.StatusCode())
	var body struct {
		ReqID string `json:"reqId"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	return body.ReqID
}

func TestResponseHeaders_RequestID(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should name the request in the error body when an anonymous request is refused", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Anonymous(t).ListOrganizationsWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		require.Regexp(t, `^req-[A-Za-z0-9]{14}$`, refusedRequestID(t, res))
		require.Empty(t, res.HTTPResponse.Header.Get("X-Request-Id"))
	})

	t.Run("should not adopt a request id the client sends", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Anonymous(t).ListOrganizationsWithResponse(t.Context(),
			withHeader("X-Request-Id", "req-chosenbyclient"), withHeader("Request-Id", "req-chosenbyclient"))

		// Assert
		require.NoError(t, err)
		require.Regexp(t, `^req-[A-Za-z0-9]{14}$`, refusedRequestID(t, res))
	})
}

func TestCORS_AllowedOrigin(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should let the site's own origin read a response with credentials", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		siteURL := h.App().SiteURL()

		// Action
		res, err := tn.Anonymous(t).GetInstanceStatusWithResponse(t.Context(), withHeader("Origin", siteURL))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, res.StatusCode())
		require.Equal(t, siteURL, res.HTTPResponse.Header.Get("Access-Control-Allow-Origin"))
		require.Equal(t, "true", res.HTTPResponse.Header.Get("Access-Control-Allow-Credentials"))
	})

	t.Run("should not let another origin read a response", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Anonymous(t).GetInstanceStatusWithResponse(t.Context(), withHeader("Origin", "https://attacker.example"))

		// Assert
		require.NoError(t, err)
		require.NotEqual(t, "https://attacker.example", res.HTTPResponse.Header.Get("Access-Control-Allow-Origin"))
		require.NotEqual(t, "*", res.HTTPResponse.Header.Get("Access-Control-Allow-Origin"))
	})
}

func TestETag_ConditionalGet(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should answer 304 with no body when an org member repeats a read with its ETag", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		first, err := tn.Admin.API.ListOrganizationsWithResponse(t.Context())
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, first.StatusCode())
		etag := first.HTTPResponse.Header.Get("ETag")
		require.NotEmpty(t, etag)

		// Action
		res, err := tn.Admin.API.ListOrganizationsWithResponse(t.Context(), withHeader("If-None-Match", etag))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotModified, res.StatusCode())
		require.Empty(t, res.Body)
	})

	t.Run("should send the body again when the ETag an org member holds is stale", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.ListOrganizationsWithResponse(t.Context(), withHeader("If-None-Match", `"stale"`))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, res.StatusCode())
		require.NotEmpty(t, res.Body)
		require.NotEmpty(t, res.HTTPResponse.Header.Get("ETag"))
	})
}
