package tunnel

import (
	"bytes"
	"context"
	"errors"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	probeTimeout          = 10 * time.Second
	probeMaxResponseBytes = 1024
)

// Probe asks a gateway whether it is alive over the health protocol. Old gateways answer "PONG",
// new ones a line of JSON.
func (c *Client) Probe(ctx context.Context, target Target) (string, error) {
	var reply string
	err := c.WithProxy(ctx, target, Options{Protocol: ProtocolHealth}, func(ctx context.Context, port int) error {
		var dialer net.Dialer
		conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(proxyHost, strconv.Itoa(port)))
		if err != nil {
			return errors.New("TCP connection error: " + nodeMessage(err))
		}
		defer conn.Close()
		reply, err = readProbeReply(conn)
		return err
	})
	return reply, err
}

func readProbeReply(conn net.Conn) (string, error) {
	var received bytes.Buffer
	chunk := make([]byte, 512)
	for {
		_ = conn.SetReadDeadline(time.Now().Add(probeTimeout))
		n, err := conn.Read(chunk)
		received.Write(chunk[:n])
		if received.Len() > probeMaxResponseBytes {
			return "", errors.New("Probe response exceeded 1KB limit")
		}
		if reply := strings.TrimSpace(received.String()); isCompleteReply(reply) {
			return reply, nil
		}
		switch {
		case err == nil:
		case errors.Is(err, os.ErrDeadlineExceeded):
			return "", errors.New("TCP connection timeout")
		default:
			return "", errors.New("Connection closed without receiving response")
		}
	}
}

func isCompleteReply(reply string) bool {
	return reply == "PONG" || strings.Contains(reply, "\n") || strings.HasSuffix(reply, "}")
}
