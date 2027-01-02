package middlewares

import (
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

// ForwardWritesToPrimary makes this instance a read replica of the API: every
// POST, PUT, DELETE and PATCH under /api is proxied to the primary instance,
// body untouched, and the primary's response is returned as is. It mirrors
// backend/src/server/plugins/primary-forwarding-mode.ts.
//
// The TS plugin forwards after the replica authenticated the request; here the
// request is forwarded before local authentication and the primary authenticates
// it, so a replica never answers a write itself either way.
func ForwardWritesToPrimary(logger *slog.Logger, primaryURL string, writeError func(http.ResponseWriter, *http.Request, error)) (func(http.Handler) http.Handler, error) {
	primary, err := url.Parse(primaryURL)
	if err != nil || primary.Scheme == "" || primary.Host == "" {
		return nil, fmt.Errorf("INFISICAL_PRIMARY_INSTANCE_URL must be an absolute URL, got %q", primaryURL)
	}
	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(primary)
			pr.Out.Host = primary.Host
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			logger.ErrorContext(r.Context(), "failed to forward a write to the primary instance", slog.Any("error", err))
			writeError(w, r, fmt.Errorf("forward to primary instance: %w", err))
		},
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if isWrite(r.Method) && strings.HasPrefix(r.URL.Path, "/api") {
				proxy.ServeHTTP(w, r)
				return
			}
			next.ServeHTTP(w, r)
		})
	}, nil
}

func isWrite(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch:
		return true
	default:
		return false
	}
}
