package route

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/andybalholm/brotli"
	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

type thingReq struct {
	ID string `path:"id"`
}
type thingRes struct {
	Name string `json:"name" doc:"The name of the thing"`
}

// docsServer registers 40 "Folders" routes and one "Secret Tags" route, then mounts the spec.
func docsServer(t *testing.T) http.Handler {
	t.Helper()
	mux := chi.NewRouter()
	spec := NewSpec()
	router := NewRouter(mux, &Hooks{}, spec)
	handler := func(context.Context, *thingReq) (*thingRes, error) { return &thingRes{Name: "thing"}, nil }
	for i := range 40 {
		Register(router, Route[thingReq, thingRes]{
			Method: http.MethodGet, Path: "/api/v1/things-" + string(rune('a'+i%26)) + string(rune('a'+i/26)) + "/{id}",
			OperationID: "getThing", Tags: []string{"Folders"}, RateLimit: NoLimit, Handler: handler,
		})
	}
	Register(router, Route[thingReq, thingRes]{
		Method: http.MethodGet, Path: "/api/v1/tags/{id}", OperationID: "getTag", Tags: []string{"Secret Tags"}, RateLimit: NoLimit, Handler: handler,
	})
	spec.Mount(mux, func(w http.ResponseWriter, _ *http.Request, err error) {
		var invalid *errutil.ValidationError
		if errors.As(err, &invalid) {
			w.WriteHeader(http.StatusUnprocessableEntity)
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
	})
	return mux
}

func getSpec(h http.Handler, method, target, acceptEncoding string) *httptest.ResponseRecorder {
	req := httptest.NewRequestWithContext(context.Background(), method, target, http.NoBody)
	if acceptEncoding != "" {
		req.Header.Set("Accept-Encoding", acceptEncoding)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func specPaths(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var document struct {
		Paths   map[string]any   `json:"paths"`
		Servers []map[string]any `json:"servers"`
	}
	require.NoError(t, json.Unmarshal(body, &document))
	require.Len(t, document.Servers, 3)
	return document.Paths
}

func TestSpecMount_ServesTheSpecUncompressedCacheableAndVarying(t *testing.T) {
	res := getSpec(docsServer(t), "GET", "/api/docs/json", "")
	require.Equal(t, http.StatusOK, res.Code)
	require.Equal(t, "application/json; charset=utf-8", res.Header().Get("Content-Type"))
	require.Empty(t, res.Header().Get("Content-Encoding"))
	require.Equal(t, "public, max-age=600", res.Header().Get("Cache-Control"))
	require.Equal(t, "accept-encoding", res.Header().Get("Vary"))
	require.Contains(t, specPaths(t, res.Body.Bytes()), "/api/v1/tags/{id}")
}

func TestSpecMount_NegotiatesTheEncoding(t *testing.T) {
	h := docsServer(t)
	identity := getSpec(h, "GET", "/api/docs/json", "")

	br := getSpec(h, "GET", "/api/docs/json", "gzip, deflate, br")
	require.Equal(t, "br", br.Header().Get("Content-Encoding"))
	decoded, err := io.ReadAll(brotli.NewReader(br.Body))
	require.NoError(t, err)
	require.Equal(t, identity.Body.String(), string(decoded))

	gz := getSpec(h, "GET", "/api/docs/json", "gzip")
	require.Equal(t, "gzip", gz.Header().Get("Content-Encoding"))
	require.Less(t, gz.Body.Len(), identity.Body.Len())
	reader, err := gzip.NewReader(bytes.NewReader(gz.Body.Bytes()))
	require.NoError(t, err)
	decoded, err = io.ReadAll(reader)
	require.NoError(t, err)
	require.Equal(t, identity.Body.String(), string(decoded))

	require.Equal(t, "gzip", getSpec(h, "GET", "/api/docs/json", "*").Header().Get("Content-Encoding"), "a wildcard does not imply brotli")
	require.Empty(t, getSpec(h, "GET", "/api/docs/json", "br;q=0, gzip;q=0").Header().Get("Content-Encoding"))
	require.Equal(t, "gzip", getSpec(h, "GET", "/api/docs/json", "br;q=0, GZIP;q=0.5").Header().Get("Content-Encoding"))
}

func TestSpecMount_ETagDiffersPerEncodingAndIsStable(t *testing.T) {
	h := docsServer(t)
	identity := getSpec(h, "GET", "/api/docs/json", "").Header().Get("Etag")
	gz := getSpec(h, "GET", "/api/docs/json", "gzip").Header().Get("Etag")
	require.Regexp(t, `^"[A-Za-z0-9+/=]+"$`, identity)
	require.Equal(t, identity[:len(identity)-1]+`-gzip"`, gz)
	require.Equal(t, gz, getSpec(h, "GET", "/api/docs/json", "gzip").Header().Get("Etag"))
}

func TestSpecMount_ServesYamlAndAnswersHead(t *testing.T) {
	h := docsServer(t)
	yamlRes := getSpec(h, "GET", "/api/docs/yaml", "")
	require.Equal(t, "application/x-yaml", yamlRes.Header().Get("Content-Type"))
	require.Contains(t, yamlRes.Body.String(), "openapi:")

	head := getSpec(h, "HEAD", "/api/docs/json", "")
	require.Equal(t, http.StatusOK, head.Code)
	require.Equal(t, "application/json; charset=utf-8", head.Header().Get("Content-Type"))
	require.Zero(t, head.Body.Len())
}

func TestSpecMount_FiltersTheJsonSpecByTagSlug(t *testing.T) {
	h := docsServer(t)
	paths := specPaths(t, getSpec(h, "GET", "/api/docs/json?tag=secret-tags", "").Body.Bytes())
	require.Len(t, paths, 1)
	require.Contains(t, paths, "/api/v1/tags/{id}")

	require.Empty(t, specPaths(t, getSpec(h, "GET", "/api/docs/json?tag=identities", "").Body.Bytes()))
	require.Len(t, specPaths(t, getSpec(h, "GET", "/api/docs/json", "").Body.Bytes()), 41, "a tagged request leaves the full spec intact")
	require.Equal(t, http.StatusUnprocessableEntity, getSpec(h, "GET", "/api/docs/json?tag=Secret%20Tags", "").Code)
	require.Contains(t, getSpec(h, "GET", "/api/docs/yaml?tag=secret-tags", "").Body.String(), "things-", "yaml is never filtered")
}

func TestVaryOnAcceptEncoding_KeepsExistingEntriesWithoutDuplicates(t *testing.T) {
	h := http.Header{"Vary": {"Origin"}}
	varyOnAcceptEncoding(h)
	require.Equal(t, "Origin, accept-encoding", h.Get("Vary"))
	varyOnAcceptEncoding(h)
	require.Equal(t, "Origin, accept-encoding", h.Get("Vary"))
	star := http.Header{"Vary": {"*"}}
	varyOnAcceptEncoding(star)
	require.Equal(t, "*", star.Get("Vary"))
}
