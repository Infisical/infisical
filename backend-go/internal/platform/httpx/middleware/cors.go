package middlewares

import (
	"net/http"
	"slices"
	"strings"
)

// CORSConfig mirrors the @fastify/cors options app.ts passes. Credentials are always allowed.
type CORSConfig struct {
	// AllowedOrigins is CORS_ALLOWED_ORIGINS plus SITE_URL. Only used when non-empty.
	AllowedOrigins []string
	// SiteURL is sent as the allowed origin on every response when AllowedOrigins is empty.
	// With both empty, the request's own origin is reflected.
	SiteURL string
	// AllowedHeaders is CORS_ALLOWED_HEADERS. When empty a preflight reflects the headers it asks for.
	AllowedHeaders []string
}

// @fastify/cors 11 default.
const corsAllowedMethods = "GET,HEAD,POST"

func addVary(h http.Header, value string) {
	for _, existing := range h.Values("Vary") {
		for _, field := range strings.Split(existing, ",") {
			if strings.EqualFold(strings.TrimSpace(field), value) {
				return
			}
		}
	}
	h.Add("Vary", value)
}

// CORS ports the @fastify/cors behaviour of the TS server, including its strict
// preflight: an OPTIONS request without Origin and Access-Control-Request-Method is a 400.
func CORS(cfg *CORSConfig) func(http.Handler) http.Handler {
	allowAny := slices.Contains(cfg.AllowedOrigins, "*")
	fixedOrigin := ""
	switch {
	case allowAny:
		fixedOrigin = "*"
	case len(cfg.AllowedOrigins) == 0:
		fixedOrigin = cfg.SiteURL
	}
	allowedHeaders := strings.Join(cfg.AllowedHeaders, ", ")

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			h := w.Header()
			origin := r.Header.Get("Origin")

			switch {
			case fixedOrigin != "":
				h.Set("Access-Control-Allow-Origin", fixedOrigin)
			default:
				addVary(h, "Origin")
				reflect := len(cfg.AllowedOrigins) == 0 || slices.Contains(cfg.AllowedOrigins, origin)
				if origin != "" && reflect {
					h.Set("Access-Control-Allow-Origin", origin)
				}
			}
			h.Set("Access-Control-Allow-Credentials", "true")

			if r.Method != http.MethodOptions {
				next.ServeHTTP(w, r)
				return
			}

			if origin == "" || r.Header.Get("Access-Control-Request-Method") == "" {
				h.Set("Content-Type", "text/plain")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte("Invalid Preflight Request"))
				return
			}
			h.Set("Access-Control-Allow-Methods", corsAllowedMethods)
			if allowedHeaders != "" {
				h.Set("Access-Control-Allow-Headers", allowedHeaders)
			} else {
				addVary(h, "Access-Control-Request-Headers")
				if requested := r.Header.Get("Access-Control-Request-Headers"); requested != "" {
					h.Set("Access-Control-Allow-Headers", requested)
				}
			}
			h.Set("Content-Length", "0")
			w.WriteHeader(http.StatusNoContent)
		})
	}
}
