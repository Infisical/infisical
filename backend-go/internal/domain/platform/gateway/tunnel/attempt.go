package tunnel

import (
	"context"
	"sync"
)

// Attempt records what happened to one try of a gateway operation. Providers rewrap whatever the
// tunnel returns, so pool failover reads this side channel rather than an error type.
type Attempt struct {
	mu                sync.Mutex
	transportFailed   bool
	tunnelEstablished bool
}

type attemptKey struct{}

// WithAttempt returns a context whose tunnels report to attempt.
func WithAttempt(ctx context.Context, attempt *Attempt) context.Context {
	return context.WithValue(ctx, attemptKey{}, attempt)
}

// Replayable says whether the attempt failed before anything could reach the target, so another
// gateway may be tried. Once a tunnel came up a half-applied change could be applied twice.
func (a *Attempt) Replayable() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.transportFailed && !a.tunnelEstablished
}

func markTransportFailure(ctx context.Context) {
	if a, ok := ctx.Value(attemptKey{}).(*Attempt); ok {
		a.mu.Lock()
		a.transportFailed = true
		a.mu.Unlock()
	}
}

func markTunnelEstablished(ctx context.Context) {
	if a, ok := ctx.Value(attemptKey{}).(*Attempt); ok {
		a.mu.Lock()
		a.tunnelEstablished = true
		a.mu.Unlock()
	}
}

// MarkTransportFailureForTest lets tests of consumers simulate a tunnel that failed before it was
// established.
func MarkTransportFailureForTest(ctx context.Context) { markTransportFailure(ctx) }
