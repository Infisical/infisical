package middlewares

import (
	"bufio"
	"net"
	"net/http"
)

// passthrough gives a wrapping ResponseWriter the optional interfaces streaming
// and WebSocket handlers need, forwarded to the writer it wraps.
type passthrough struct{ http.ResponseWriter }

func (p passthrough) Unwrap() http.ResponseWriter { return p.ResponseWriter }

func (p passthrough) Flush() {
	_ = http.NewResponseController(p.ResponseWriter).Flush() //nolint:errcheck // http.Flusher has no error to return
}

func (p passthrough) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return http.NewResponseController(p.ResponseWriter).Hijack()
}

// beforeHeaderWriter runs a hook once, right before the status line is sent,
// which is when Fastify runs its onSend hooks.
type beforeHeaderWriter struct {
	passthrough
	beforeHeader func(status int)
	wroteHeader  bool
}

func (w *beforeHeaderWriter) WriteHeader(status int) {
	if !w.wroteHeader {
		w.wroteHeader = true
		w.beforeHeader(status)
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *beforeHeaderWriter) Write(b []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(b)
}

func (w *beforeHeaderWriter) Flush() {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	w.passthrough.Flush()
}
