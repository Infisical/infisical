package redis

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"strings"
	"syscall"
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestErrorKey(t *testing.T) {
	refused := &net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}
	assert.Equal(t, "ECONNREFUSED", errorKey(refused))
	assert.Equal(t, "ENOTFOUND", errorKey(&net.DNSError{Err: "no such host", Name: "redis"}))
	assert.Equal(t, "ECONNRESET", errorKey(io.EOF))
	assert.Equal(t, "NOAUTH", errorKey(errors.New("NOAUTH Authentication required.")))
	assert.Equal(t, "CLUSTERDOWN", errorKey(errors.New("CLUSTERDOWN Hash slot not served")))
	assert.Equal(t, "Error", errorKey(errors.New("something else 10.0.0.1:6379")))
}

func countLines(buf *bytes.Buffer) int {
	return strings.Count(buf.String(), "\n")
}

func TestErrorLogger_ThrottlesPerErrorKeyAndNode(t *testing.T) {
	var out bytes.Buffer
	now := time.Now()
	errorLog := NewErrorLogger(slog.New(slog.NewTextHandler(&out, nil)), "queue", "")
	errorLog.now = func() time.Time { return now }
	ctx := context.Background()
	refused := &net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}

	for range 5 {
		errorLog.Log(ctx, refused, "")
	}
	assert.Equal(t, 1, countLines(&out), "repeats inside the window are held back")
	assert.Contains(t, out.String(), "Redis connection error [client=queue] [error=ECONNREFUSED] [suppressedCount=0]")

	errorLog.Log(ctx, errors.New("NOAUTH Authentication required."), "")
	errorLog.Log(ctx, refused, "10.0.0.1:6379")
	errorLog.Log(ctx, refused, "10.0.0.2:6379")
	assert.Equal(t, 4, countLines(&out), "another error or another node gets its own line")
	assert.Contains(t, out.String(), "[node=10.0.0.2:6379]")

	out.Reset()
	now = now.Add(errorLogThrottle + time.Second)
	errorLog.Log(ctx, refused, "")
	assert.Contains(t, out.String(), "[suppressedCount=4]", "the next line reports what was held back")

	out.Reset()
	errorLog.Log(ctx, refused, "")
	assert.Zero(t, countLines(&out))
	errorLog.Reset()
	errorLog.Log(ctx, refused, "")
	assert.Equal(t, 1, countLines(&out), "after a reset the first error is logged again")
}

func TestIsConnectionError(t *testing.T) {
	assert.False(t, isConnectionError(nil))
	assert.False(t, isConnectionError(goredis.Nil))
	assert.False(t, isConnectionError(context.Canceled))
	assert.True(t, isConnectionError(&net.OpError{Op: "read", Err: syscall.ECONNRESET}))
	assert.True(t, isConnectionError(io.EOF))
}

func TestAttachConnectionLogging_LogsOutageAndRecovery(t *testing.T) {
	listener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := listener.Addr().String()
	require.NoError(t, listener.Close())

	var out bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&out, nil))
	client := goredis.NewClient(&goredis.Options{Addr: addr, MaxRetries: -1, DialTimeout: time.Second})
	defer client.Close()
	AttachConnectionLogging(client, logger, "main")
	ctx := context.Background()

	for range 3 {
		require.Error(t, client.Ping(ctx).Err())
	}
	assert.Equal(t, 1, strings.Count(out.String(), "Redis connection error [client=main] [error=ECONNREFUSED]"))
	assert.NotContains(t, out.String(), "[node=", "a standalone client has no node to name")

	// Something now accepts connections on the address: the dial succeeds even though no Redis answers.
	listener, err = (&net.ListenConfig{}).Listen(context.Background(), "tcp", addr)
	if err != nil {
		t.Skipf("could not listen on the released port again: %v", err)
	}
	defer listener.Close()
	go func() {
		for {
			conn, acceptErr := listener.Accept()
			if acceptErr != nil {
				return
			}
			_ = conn.Close()
		}
	}()
	_ = client.Ping(ctx).Err()

	assert.Contains(t, out.String(), "Redis connection restored [client=main]")
}

func TestErrorLogger_CallersShareOneLimitAndTheirFieldsAreLogged(t *testing.T) {
	var out bytes.Buffer
	errorLog := NewErrorLogger(slog.New(slog.NewTextHandler(&out, nil)), "queue", "Queue error")
	ctx := context.Background()
	refused := &net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}

	errorLog.Log(ctx, refused, "", slog.String("queue", "audit-log"))
	errorLog.Log(ctx, refused, "", slog.String("queue", "secret-sync"))

	assert.Equal(t, 1, countLines(&out))
	assert.Contains(t, out.String(), "Queue error [client=queue] [error=ECONNREFUSED] [suppressedCount=0] [queue=audit-log] [message=")
}
