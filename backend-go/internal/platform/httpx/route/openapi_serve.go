package route

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/andybalholm/brotli"
	"github.com/go-chi/chi/v5"
	"gopkg.in/yaml.v3"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	specCacheMaxAgeSeconds = 600
	maxTaggedSpecPayloads  = 20
)

// specPayload is one rendering of the spec, compressed once so every request is a memory copy.
type specPayload struct {
	contentType string
	etagBase    string
	identity    []byte
	br          []byte
	gzip        []byte
}

// specServer serves the spec the way backend/src/server/plugins/swagger.ts does.
// Payloads are built on first use, after every route is registered, and kept:
// the spec cannot change while the process runs.
type specServer struct {
	spec       *Spec
	writeError func(http.ResponseWriter, *http.Request, error)
	tagBySlug  map[string]string

	mu       sync.Mutex
	full     map[string]*specPayload // by format
	tagged   map[string]*specPayload // by tag
	tagOrder []string                // oldest first, to evict beyond maxTaggedSpecPayloads
}

var nonSlugChars = regexp.MustCompile(`[^a-z0-9]+`)

// tagSlug is how a tag is named in ?tag= ("secret-tags" for "Secret Tags"), so callers need no URL encoding.
func tagSlug(tag string) string {
	return nonSlugChars.ReplaceAllString(strings.ToLower(tag), "-")
}

// Mount serves the OpenAPI document at /api/docs/json (optionally narrowed with
// ?tag=<slug>) and /api/docs/yaml, with br/gzip negotiation, an ETag per
// encoding and a ten-minute public cache lifetime.
func (s *Spec) Mount(mux chi.Router, writeError func(http.ResponseWriter, *http.Request, error)) {
	server := &specServer{
		spec: s, writeError: writeError,
		tagBySlug: make(map[string]string, len(DocsTags)),
		full:      map[string]*specPayload{}, tagged: map[string]*specPayload{},
	}
	for _, tag := range DocsTags {
		server.tagBySlug[tagSlug(tag)] = tag
	}
	for _, format := range []string{"json", "yaml"} {
		handler := server.handler(format)
		mux.Get("/api/docs/"+format, handler)
		mux.Head("/api/docs/"+format, handler)
	}
}

func (s *specServer) handler(format string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tag := ""
		if slug, given := r.URL.Query()["tag"]; given {
			var known bool
			if tag, known = s.tagBySlug[slug[0]]; !known {
				s.writeError(w, r, errutil.Invalid("Invalid enum value. Received '"+slug[0]+"'", "tag"))
				return
			}
		}
		// Only the JSON spec is filtered by tag.
		if format != "json" {
			tag = ""
		}
		payload, err := s.payload(format, tag)
		if err != nil {
			s.writeError(w, r, fmt.Errorf("build the OpenAPI spec: %w", err))
			return
		}

		encoding := pickSpecEncoding(r.Header.Values("Accept-Encoding"))
		body, etag := payload.identity, payload.etagBase
		switch encoding {
		case "br":
			body, etag = payload.br, etag+"-br"
		case "gzip":
			body, etag = payload.gzip, etag+"-gzip"
		}

		h := w.Header()
		h.Set("Content-Type", payload.contentType)
		h.Set("Etag", `"`+etag+`"`)
		h.Set("Cache-Control", "public, max-age="+strconv.Itoa(specCacheMaxAgeSeconds))
		varyOnAcceptEncoding(h)
		if encoding != "" {
			h.Set("Content-Encoding", encoding)
		}
		h.Set("Content-Length", strconv.Itoa(len(body)))
		if r.Method != http.MethodHead {
			_, _ = w.Write(body)
		}
	}
}

func (s *specServer) payload(format, tag string) (*specPayload, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if tag == "" {
		if cached := s.full[format]; cached != nil {
			return cached, nil
		}
	} else if cached := s.tagged[tag]; cached != nil {
		return cached, nil
	}

	document := s.spec.Document()
	if tag != "" {
		filterDocumentByTag(document, tag)
	}
	built, err := buildSpecPayload(document, format)
	if err != nil {
		return nil, err
	}
	if tag == "" {
		s.full[format] = built
		return built, nil
	}
	if len(s.tagOrder) >= maxTaggedSpecPayloads {
		delete(s.tagged, s.tagOrder[0])
		s.tagOrder = s.tagOrder[1:]
	}
	s.tagged[tag] = built
	s.tagOrder = append(s.tagOrder, tag)
	return built, nil
}

// filterDocumentByTag keeps the operations carrying tag and drops paths left empty.
func filterDocumentByTag(document map[string]any, tag string) {
	paths, ok := document["paths"].(obj)
	if !ok {
		return
	}
	kept := obj{}
	for url, item := range paths {
		operations, ok := item.(obj)
		if !ok {
			continue
		}
		matching := obj{}
		for method, operation := range operations {
			if operationHasTag(operation, tag) {
				matching[method] = operation
			}
		}
		if len(matching) > 0 {
			kept[url] = matching
		}
	}
	document["paths"] = kept
}

func operationHasTag(operation any, tag string) bool {
	o, ok := operation.(obj)
	if !ok {
		return false
	}
	tags, ok := o["tags"].([]string)
	return ok && slices.Contains(tags, tag)
}

func buildSpecPayload(document map[string]any, format string) (*specPayload, error) {
	payload := &specPayload{contentType: "application/json; charset=utf-8"}
	var err error
	if format == "yaml" {
		payload.contentType = "application/x-yaml"
		payload.identity, err = yaml.Marshal(document)
	} else {
		payload.identity, err = json.Marshal(document)
	}
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(payload.identity)
	payload.etagBase = base64.StdEncoding.EncodeToString(sum[:])

	var brotlied bytes.Buffer
	bw := brotli.NewWriterLevel(&brotlied, 5)
	if _, err = bw.Write(payload.identity); err == nil {
		err = bw.Close()
	}
	if err != nil {
		return nil, err
	}
	payload.br = brotlied.Bytes()

	var gzipped bytes.Buffer
	gw := gzip.NewWriter(&gzipped)
	if _, err = gw.Write(payload.identity); err == nil {
		err = gw.Close()
	}
	if err != nil {
		return nil, err
	}
	payload.gzip = gzipped.Bytes()
	return payload, nil
}

// varyOnAcceptEncoding adds accept-encoding to Vary unless it is already there or Vary is "*".
func varyOnAcceptEncoding(h http.Header) {
	const field = "accept-encoding"
	var existing []string
	for _, entry := range strings.Split(strings.Join(h.Values("Vary"), ","), ",") {
		if entry = strings.TrimSpace(entry); entry != "" {
			if entry == "*" || strings.EqualFold(entry, field) {
				return
			}
			existing = append(existing, entry)
		}
	}
	h.Set("Vary", strings.Join(append(existing, field), ", "))
}

// pickSpecEncoding returns "br", "gzip" or "" for an Accept-Encoding header.
// Brotli is used only when named; a wildcard means gzip.
func pickSpecEncoding(header []string) string {
	weights := map[string]float64{}
	for _, directive := range strings.Split(strings.Join(header, ","), ",") {
		token, params, _ := strings.Cut(strings.TrimSpace(directive), ";")
		if token == "" {
			continue
		}
		weight := 1.0
		for _, param := range strings.Split(params, ";") {
			if q, isQuality := strings.CutPrefix(strings.TrimSpace(param), "q="); isQuality {
				if parsed, err := strconv.ParseFloat(q, 64); err == nil {
					weight = parsed
				}
				break
			}
		}
		weights[strings.ToLower(token)] = weight
	}
	if weights["br"] > 0 {
		return "br"
	}
	gzipWeight, named := weights["gzip"]
	if !named {
		gzipWeight = weights["*"]
	}
	if gzipWeight > 0 {
		return "gzip"
	}
	return ""
}
