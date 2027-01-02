package ws

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/require"
)

// echoServer echoes text messages until the client goes away, and reports the read error that ended it.
func echoServer(t *testing.T, opts Options) (url string, readErr chan error) {
	t.Helper()
	readErr = make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := Accept(w, r, opts)
		if err != nil {
			readErr <- err
			return
		}
		defer conn.CloseNow()
		for {
			kind, payload, err := conn.Read(r.Context())
			if err != nil {
				readErr <- err
				return
			}
			if err := conn.Write(r.Context(), kind, payload); err != nil {
				readErr <- err
				return
			}
		}
	}))
	t.Cleanup(server.Close)
	return "ws" + strings.TrimPrefix(server.URL, "http"), readErr
}

func TestAccept_EchoesMessagesUpToTheLimit(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url, readErr := echoServer(t, Options{Subprotocols: []string{"infisical"}})

	conn, res, err := websocket.Dial(ctx, url, &websocket.DialOptions{Subprotocols: []string{"infisical"}})
	require.NoError(t, err)
	defer closeBody(res)
	require.Equal(t, "infisical", res.Header.Get("Sec-WebSocket-Protocol"))
	conn.SetReadLimit(MaxPayloadBytes)

	message := strings.Repeat("a", MaxPayloadBytes)
	require.NoError(t, conn.Write(ctx, websocket.MessageText, []byte(message)))
	_, echoed, err := conn.Read(ctx)
	require.NoError(t, err)
	require.Equal(t, message, string(echoed))

	require.NoError(t, conn.Close(websocket.StatusNormalClosure, ""))
	require.True(t, IsClosed(<-readErr))
}

func TestAccept_ClosesOnAMessageOverTheLimit(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url, _ := echoServer(t, Options{})

	conn, res, err := websocket.Dial(ctx, url, nil)
	require.NoError(t, err)
	defer closeBody(res)
	defer conn.CloseNow()
	require.NoError(t, conn.Write(ctx, websocket.MessageText, []byte(strings.Repeat("a", MaxPayloadBytes+1))))
	_, _, err = conn.Read(ctx)
	require.Equal(t, websocket.StatusMessageTooBig, websocket.CloseStatus(err))
}

func TestAccept_RefusesACrossOriginBrowser(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url, readErr := echoServer(t, Options{})

	_, res, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"https://evil.example"}}})
	require.Error(t, err)
	defer closeBody(res)
	require.Equal(t, http.StatusForbidden, res.StatusCode)
	require.False(t, IsClosed(<-readErr))
}

// A successful dial hands the connection over and leaves the response without a body.
func closeBody(res *http.Response) {
	if res != nil && res.Body != nil {
		_ = res.Body.Close()
	}
}
