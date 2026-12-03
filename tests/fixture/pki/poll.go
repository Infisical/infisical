package pki

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/stretchr/testify/require"
)

// pollReadTimeout bounds one read, so one stuck response cannot use up the whole wait.
const pollReadTimeout = 10 * time.Second

// Poll reads until done holds and returns the last value read. read returns the decoded
// value with the response's status code and body. Transport errors, 429s and 5xx
// responses are retried; any other failed read ends the wait at once, including a 200
// that read could not decode, for which read returns the status and body with its error.
func Poll[T any](tt *testing.T, what string, read func(ctx context.Context) (T, int, []byte, error), done func(T) bool, opts ...wait.Option) T {
	tt.Helper()
	type outcome struct {
		v   T
		err error
	}
	got, err := wait.For(tt.Context(), func(ctx context.Context) (outcome, bool, error) {
		v, stop, err := pollOnce(ctx, what, read, done)
		if !stop {
			return outcome{}, false, err
		}
		return outcome{v: v, err: err}, true, err
	}, opts...)
	require.NoErrorf(tt, err, "waiting on %s", what)
	require.NoError(tt, got.err)
	return got.v
}

// pollOnce is one read of Poll. stop reports whether the wait ends, on done or on a
// failure retrying cannot clear; err is that failure, or the retried one.
func pollOnce[T any](ctx context.Context, what string, read func(ctx context.Context) (T, int, []byte, error), done func(T) bool) (v T, stop bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, pollReadTimeout)
	defer cancel()
	v, status, body, err := read(ctx)
	if err != nil && status == http.StatusOK {
		return v, true, fmt.Errorf("%s returned an unexpected 200: %w: %s", what, err, apierr.Body(body))
	}
	if err != nil {
		return v, false, fmt.Errorf("%s: %w", what, err)
	}
	if status != http.StatusOK {
		temporary := status == http.StatusTooManyRequests || status >= 500
		return v, !temporary, fmt.Errorf("%s returned %d: %s", what, status, apierr.Body(body))
	}
	return v, done(v), nil
}

// ReadResponse does one read for Poll with a generated WithResponse method. A body that
// does not decode comes back as an *api.DecodeError, which keeps the status and body, so
// Poll ends the wait on a malformed 200 instead of retrying it.
func ReadResponse[R api.Responder](ctx context.Context, call func(context.Context) (R, error)) (R, int, []byte, error) {
	res, err := call(ctx)
	if decodeErr, ok := errors.AsType[*api.DecodeError](err); ok {
		return res, decodeErr.StatusCode, decodeErr.Body, err
	}
	if err != nil {
		return res, 0, nil, err
	}
	base := res.Base()
	return res, base.StatusCode(), base.Body, nil
}
