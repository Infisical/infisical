package webui

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
)

// apiReferenceDocsURL is part of the not-found body the TS error handler sends.
const apiReferenceDocsURL = "https://infisical.com/docs/api-reference"

// RuntimeEnv is the non-sensitive configuration the frontend needs before it
// loads, served as /runtime-ui-env.js. Field order is the order serve-ui.ts emits.
type RuntimeEnv struct {
	CaptchaSiteKey            string `json:"CAPTCHA_SITE_KEY,omitempty"`
	PosthogAPIKey             string `json:"POSTHOG_API_KEY,omitempty"`
	IntercomID                string `json:"INTERCOM_ID,omitempty"`
	TelemetryCapturingEnabled bool   `json:"TELEMETRY_CAPTURING_ENABLED"`
	CDNHost                   string `json:"CDN_HOST"`
}

// StorageHostnames returns the object storage hostnames a server admin allowed
// browsers to reach (instance settings, allowedStorageHostnames).
type StorageHostnames interface {
	AllowedStorageHostnames(ctx context.Context) ([]string, error)
}

// Options configure Mount.
type Options struct {
	Logger     *slog.Logger
	RuntimeEnv RuntimeEnv
	// Standalone serves the embedded frontend; without it only /runtime-ui-env.js is mounted.
	Standalone bool
	Build      fs.FS
	Index      IndexOptions
	Storage    StorageHostnames
	// RequestID reads the request id for the not-found body.
	RequestID func(ctx context.Context) string
}

// Mount registers /runtime-ui-env.js and, in standalone mode, one route per
// built file plus the SPA fallback. It returns ErrNoBuild when standalone mode
// is on and the binary has no frontend build.
func Mount(mux chi.Router, opts *Options) error {
	runtimeEnvJS, err := runtimeEnvScript(opts.RuntimeEnv)
	if err != nil {
		return err
	}
	getAndHead(mux, "/runtime-ui-env.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(runtimeEnvJS))
	})
	if !opts.Standalone {
		return nil
	}

	rawIndex, err := fs.ReadFile(opts.Build, "index.html")
	if errors.Is(err, fs.ErrNotExist) {
		return ErrNoBuild
	}
	if err != nil {
		return err
	}
	indexHTML := PrepareIndex(string(rawIndex), opts.Index)

	if err := mountFiles(mux, opts.Build); err != nil {
		return err
	}

	// Every method lands here when no route matches, so a wrong method gets Fastify's 404 and not chi's 405.
	mux.HandleFunc("/*", func(w http.ResponseWriter, r *http.Request) {
		isPageRequest := r.Method == http.MethodGet || r.Method == http.MethodHead
		if !isPageRequest || strings.HasPrefix(r.URL.Path, "/api") {
			NotFound(w, r, opts.RequestID)
			return
		}
		page := indexHTML
		hostnames, err := opts.Storage.AllowedStorageHostnames(r.Context())
		if err != nil {
			opts.Logger.WarnContext(r.Context(), "serve-ui: could not load allowed storage hostnames", slog.Any("error", err))
		} else {
			page = WithAllowedStorageHostnames(indexHTML, hostnames)
		}
		h := w.Header()
		h.Set("Content-Type", "text/html; charset=utf-8")
		h.Set("Cache-Control", "no-cache, no-store, must-revalidate")
		h.Set("Pragma", "no-cache")
		h.Set("Expires", "0")
		http.ServeContent(w, r, "", time.Time{}, strings.NewReader(page))
	})
	return nil
}

// mountFiles registers an exact route per built file (@fastify/static with
// wildcard: false), so an unknown path falls through to the SPA fallback.
func mountFiles(mux chi.Router, build fs.FS) error {
	return fs.WalkDir(build, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || strings.HasPrefix(path.Base(name), ".") {
			return nil
		}
		content, err := fs.ReadFile(build, name)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(content)
		etag := `"` + hex.EncodeToString(sum[:16]) + `"`
		contentType := mime.TypeByExtension(path.Ext(name))
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		// Locale files keep fixed paths, so a pod still on the previous release can answer a new
		// build's request for them. Revalidating stops that stale copy from being cached for 30 days.
		cacheControl := "public, max-age=2592000, immutable"
		if strings.HasPrefix(name, "locales/") {
			cacheControl = "no-cache"
		}
		getAndHead(mux, "/"+name, func(w http.ResponseWriter, r *http.Request) {
			h := w.Header()
			h.Set("Content-Type", contentType)
			h.Set("Cache-Control", cacheControl)
			h.Set("ETag", etag)
			http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(content))
		})
		return nil
	})
}

// getAndHead mirrors Fastify, which exposes HEAD for every GET route.
func getAndHead(mux chi.Router, pattern string, h http.HandlerFunc) {
	mux.Get(pattern, h)
	mux.Head(pattern, h)
}

func runtimeEnvScript(env RuntimeEnv) ([]byte, error) {
	var config bytes.Buffer
	enc := json.NewEncoder(&config)
	enc.SetEscapeHTML(false) // JSON.stringify does not escape <, > or &
	if err := enc.Encode(env); err != nil {
		return nil, err
	}
	// The whitespace is the TS template literal's, so the script is byte-identical.
	js := `window.__INFISICAL_RUNTIME_ENV__ = Object.freeze(` + strings.TrimSpace(config.String()) + `);
        window.__toCdnUrl = function(filename) {
          var cdnHost = window.__INFISICAL_RUNTIME_ENV__.CDN_HOST || "";
          if (cdnHost && filename.startsWith("assets/")) {
            return cdnHost + "/" + filename;
          }
          return "/" + filename;
        };`
	return []byte(js), nil
}

// NotFound writes the body the TS error handler sends for a route that does not exist.
func NotFound(w http.ResponseWriter, r *http.Request, requestID func(context.Context) string) {
	body := struct {
		ReqID            string `json:"reqId"`
		StatusCode       int    `json:"statusCode"`
		Message          string `json:"message"`
		Error            string `json:"error"`
		DocumentationURL string `json:"documentationUrl"`
	}{
		StatusCode:       http.StatusNotFound,
		Message:          "Route " + r.Method + ":" + r.URL.RequestURI() + " not found",
		Error:            "Not Found",
		DocumentationURL: apiReferenceDocsURL,
	}
	if requestID != nil {
		body.ReqID = requestID(r.Context())
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusNotFound)
	_ = json.NewEncoder(w).Encode(body)
}
