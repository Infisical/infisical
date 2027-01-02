package redis

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"
)

const errorLogThrottle = 10 * time.Second

var replyPrefixPattern = regexp.MustCompile(`^([A-Z]{4,})`)

var errnoNames = map[syscall.Errno]string{
	syscall.ECONNREFUSED: "ECONNREFUSED",
	syscall.ECONNRESET:   "ECONNRESET",
	syscall.ETIMEDOUT:    "ETIMEDOUT",
	syscall.EPIPE:        "EPIPE",
	syscall.EHOSTUNREACH: "EHOSTUNREACH",
	syscall.ENETUNREACH:  "ENETUNREACH",
}

// errorKey groups Redis errors for throttling. Keying on the message would grow without bound,
// because cluster messages embed host:port.
func errorKey(err error) string {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		if name, known := errnoNames[errno]; known {
			return name
		}
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return "ECONNRESET"
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return "ENOTFOUND"
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return "ETIMEDOUT"
	}
	if prefix := replyPrefixPattern.FindString(err.Error()); prefix != "" {
		return prefix // NOAUTH, WRONGPASS, CLUSTERDOWN, ...
	}
	return "Error"
}

// ErrorLogger writes at most one line per error key (and node) every 10 seconds, with a count of
// the repeats it held back, so a Redis outage does not flood the log.
type ErrorLogger struct {
	logger *slog.Logger
	client string
	label  string
	now    func() time.Time

	mu       sync.Mutex
	throttle map[string]*throttleState
}

type throttleState struct {
	lastLoggedAt time.Time
	suppressed   int
}

// NewErrorLogger names the client in every line. Label starts the line; empty means
// "Redis connection error".
func NewErrorLogger(logger *slog.Logger, client, label string) *ErrorLogger {
	if label == "" {
		label = "Redis connection error"
	}
	return &ErrorLogger{
		logger: logger, client: client, label: label,
		now: time.Now, throttle: map[string]*throttleState{},
	}
}

// Log records the error. Nodes are throttled separately so one failing node cannot hide another's
// line; node is empty outside a cluster. Fields are logged but not throttled on, so callers
// sharing one ErrorLogger share one limit.
func (l *ErrorLogger) Log(ctx context.Context, err error, node string, fields ...slog.Attr) {
	key := errorKey(err)
	throttleKey := key
	if node != "" {
		throttleKey = key + ":" + node
	}

	l.mu.Lock()
	now := l.now()
	state := l.throttle[throttleKey]
	if state != nil && now.Sub(state.lastLoggedAt) < errorLogThrottle {
		state.suppressed++
		l.mu.Unlock()
		return
	}
	suppressed := 0
	if state != nil {
		suppressed = state.suppressed
	}
	l.throttle[throttleKey] = &throttleState{lastLoggedAt: now}
	l.mu.Unlock()

	nodeTag := ""
	if node != "" {
		nodeTag = fmt.Sprintf(" [node=%s]", node)
	}
	attrs := []slog.Attr{
		slog.Any("err", err), slog.String("redisClient", l.client), slog.String("redisErrorKey", key),
		slog.String("redisNode", node), slog.Int("suppressedCount", suppressed),
	}
	fieldTags := ""
	for _, field := range fields {
		fieldTags += fmt.Sprintf(" [%s=%s]", field.Key, field.Value)
		attrs = append(attrs, field)
	}
	l.logger.LogAttrs(ctx, slog.LevelError,
		fmt.Sprintf("%s [client=%s] [error=%s]%s [suppressedCount=%d]%s [message=%s]", l.label, l.client, key, nodeTag, suppressed, fieldTags, err.Error()),
		attrs...,
	)
}

// Reset forgets the throttle windows. Without it, stale timestamps from one outage would swallow
// the first error of the next.
func (l *ErrorLogger) Reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	clear(l.throttle)
}

// isConnectionError separates a broken or refused connection from a command that Redis answered
// with an error (WRONGTYPE and the like), which is the caller's business, not an outage.
func isConnectionError(err error) bool {
	if err == nil || errors.Is(err, redis.Nil) || errors.Is(err, context.Canceled) {
		return false
	}
	var redisErr redis.Error
	if errors.As(err, &redisErr) {
		message := redisErr.Error()
		for _, prefix := range []string{"NOAUTH", "WRONGPASS", "CLUSTERDOWN", "LOADING", "MASTERDOWN"} {
			if strings.HasPrefix(message, prefix) {
				return true
			}
		}
		return false
	}
	var netErr net.Error
	return errors.As(err, &netErr) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

// connectionLogging is a go-redis hook. go-redis has no connection events, so an outage is seen as
// failed dials and commands, and a recovery as the first dial that succeeds afterwards.
type connectionLogging struct {
	logger *slog.Logger
	client string
	errors *ErrorLogger
	// clustered reports the node address with each error.
	clustered bool

	mu     sync.Mutex
	isDown bool
}

// AttachConnectionLogging adds throttled, named connection error logging to a client. Every client
// the application builds should carry it, each with its own name.
func AttachConnectionLogging(client redis.UniversalClient, logger *slog.Logger, name string) {
	_, clustered := client.(*redis.ClusterClient)
	client.AddHook(&connectionLogging{logger: logger, client: name, errors: NewErrorLogger(logger, name, ""), clustered: clustered})
}

func (h *connectionLogging) failed(ctx context.Context, err error, node string) {
	h.mu.Lock()
	h.isDown = true
	h.mu.Unlock()
	if !h.clustered {
		node = ""
	}
	h.errors.Log(ctx, err, node)
}

func (h *connectionLogging) connected(ctx context.Context) {
	h.errors.Reset()
	h.mu.Lock()
	wasDown := h.isDown
	h.isDown = false
	h.mu.Unlock()
	// The first connection is not news; only a recovery is worth a line.
	if wasDown {
		h.logger.InfoContext(ctx, fmt.Sprintf("Redis connection restored [client=%s]", h.client), slog.String("redisClient", h.client))
	}
}

func (h *connectionLogging) DialHook(next redis.DialHook) redis.DialHook {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := next(ctx, network, addr)
		if err != nil {
			if !errors.Is(err, context.Canceled) {
				h.failed(ctx, err, addr)
			}
			return nil, err
		}
		h.connected(ctx)
		return conn, nil
	}
}

func (h *connectionLogging) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		err := next(ctx, cmd)
		if isConnectionError(err) {
			h.failed(ctx, err, "")
		}
		return err
	}
}

func (h *connectionLogging) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		err := next(ctx, cmds)
		if isConnectionError(err) {
			h.failed(ctx, err, "")
		}
		return err
	}
}
