package middlewares

import (
	"bufio"
	"bytes"
	"crypto/sha1" //nolint:gosec // @fastify/etag's default hash; a cache validator, not a security boundary
	"encoding/base64"
	"net"
	"net/http"
	"strconv"
)

// ETag ports @fastify/etag plus the TS etag plugin: every buffered response body gets a
// strong ETag (unless the handler set one), and a matching If-None-Match turns the
// response into an empty 304 without a Content-Type.
//
// A handler that flushes or hijacks is streaming; its response is passed through untouched.
func ETag(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		buffered := &etagWriter{ResponseWriter: w, ifNoneMatch: r.Header.Get("If-None-Match")}
		next.ServeHTTP(buffered, r)
		buffered.finish()
	})
}

type etagWriter struct {
	http.ResponseWriter
	ifNoneMatch string
	status      int
	body        bytes.Buffer
	streaming   bool
}

func (w *etagWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *etagWriter) WriteHeader(status int) {
	if w.streaming {
		w.ResponseWriter.WriteHeader(status)
		return
	}
	if w.status == 0 {
		w.status = status
	}
}

func (w *etagWriter) Write(b []byte) (int, error) {
	if w.streaming {
		return w.ResponseWriter.Write(b)
	}
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.body.Write(b)
}

func (w *etagWriter) startStreaming() {
	if w.streaming {
		return
	}
	w.streaming = true
	if w.status != 0 {
		w.ResponseWriter.WriteHeader(w.status)
	}
	if w.body.Len() > 0 {
		_, _ = w.ResponseWriter.Write(w.body.Bytes())
		w.body.Reset()
	}
}

func (w *etagWriter) Flush() {
	w.startStreaming()
	_ = http.NewResponseController(w.ResponseWriter).Flush() //nolint:errcheck // http.Flusher has no error to return
}

func (w *etagWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	w.streaming = true
	return http.NewResponseController(w.ResponseWriter).Hijack()
}

func etagMatches(ifNoneMatch, etag string) bool {
	return ifNoneMatch == etag || ifNoneMatch == "W/"+etag || "W/"+ifNoneMatch == etag
}

func (w *etagWriter) finish() {
	if w.streaming {
		return
	}
	if w.status == 0 {
		w.status = http.StatusOK
	}
	h := w.Header()
	body := w.body.Bytes()

	etag := h.Get("Etag")
	if etag == "" && len(body) > 0 {
		sum := sha1.Sum(body) //nolint:gosec // see import
		etag = `"` + base64.StdEncoding.EncodeToString(sum[:]) + `"`
		h.Set("Etag", etag)
	}
	if etag != "" && w.ifNoneMatch != "" && etagMatches(w.ifNoneMatch, etag) {
		w.status = http.StatusNotModified
		body = nil
	}
	if w.status == http.StatusNotModified {
		h.Del("Content-Type")
		h.Del("Content-Length")
		w.ResponseWriter.WriteHeader(w.status)
		return
	}
	if h.Get("Content-Length") == "" && len(body) > 0 {
		h.Set("Content-Length", strconv.Itoa(len(body)))
	}
	w.ResponseWriter.WriteHeader(w.status)
	_, _ = w.ResponseWriter.Write(body)
}
