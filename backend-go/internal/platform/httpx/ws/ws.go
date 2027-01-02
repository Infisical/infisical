// Package ws upgrades HTTP requests to WebSockets with the limits of the TS
// server (@fastify/websocket with maxPayload 64 KB, registered in backend/src/server/app.ts).
// Handlers mount on route.Router.Mux() and use github.com/coder/websocket on the returned connection.
package ws

import (
	"context"
	"errors"
	"net/http"

	"github.com/coder/websocket"
)

// MaxPayloadBytes is the largest message a client may send. A larger one closes
// the connection with status 1009 (message too big).
const MaxPayloadBytes = 64 * 1024

// Options narrow an upgrade. The zero value accepts same-origin browsers and any non-browser client.
type Options struct {
	// Subprotocols the server speaks, in order of preference.
	Subprotocols []string
	// OriginPatterns are the hosts, besides the request's own, a browser may connect from.
	OriginPatterns []string
}

// Accept upgrades the request. On failure it has already written the HTTP error response.
func Accept(w http.ResponseWriter, r *http.Request, opts Options) (*websocket.Conn, error) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols:   opts.Subprotocols,
		OriginPatterns: opts.OriginPatterns,
	})
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(MaxPayloadBytes)
	return conn, nil
}

// IsClosed reports whether err is the peer closing the connection or the
// request ending, which a handler's read loop treats as a normal exit.
func IsClosed(err error) bool {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	return websocket.CloseStatus(err) != -1
}
