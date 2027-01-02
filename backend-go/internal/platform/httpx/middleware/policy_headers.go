package middlewares

import (
	"net/http"
	"strings"
)

const (
	apiContentSecurityPolicy      = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
	svgContentSecurityPolicy      = apiContentSecurityPolicy + "; style-src 'unsafe-inline'; sandbox"
	documentContentSecurityPolicy = "frame-ancestors 'self'; base-uri 'self'; object-src 'none'"

	permissionsPolicy = "accelerometer=(), bluetooth=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), " +
		"magnetometer=(), microphone=(), midi=(), serial=(), usb=(), xr-spatial-tracking=()"
)

func contentSecurityPolicyFor(contentType string) string {
	contentType = strings.ToLower(contentType)
	switch {
	case strings.Contains(contentType, "text/html"):
		return documentContentSecurityPolicy
	case strings.Contains(contentType, "image/svg+xml"):
		return svgContentSecurityPolicy
	default:
		return apiContentSecurityPolicy
	}
}

// ResponsePolicyHeaders sets Content-Security-Policy (chosen by the response content
// type) and Permissions-Policy on every response except a 304, unless the handler set them.
func ResponsePolicyHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		next.ServeHTTP(&beforeHeaderWriter{passthrough: passthrough{w}, beforeHeader: func(status int) {
			if status == http.StatusNotModified {
				return
			}
			if h.Get("Content-Security-Policy") == "" {
				h.Set("Content-Security-Policy", contentSecurityPolicyFor(h.Get("Content-Type")))
			}
			if h.Get("Permissions-Policy") == "" {
				h.Set("Permissions-Policy", permissionsPolicy)
			}
		}}, r)
	})
}
