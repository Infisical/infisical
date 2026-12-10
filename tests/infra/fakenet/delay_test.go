package fakenet

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func (r *rig) do(ctx context.Context, t *testing.T, method, key, name string) (int, error) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, method, r.fakes.URL+"/items/"+name, nil)
	require.NoError(t, err)
	req.Host = testHost
	req.Header.Set("Authorization", "Bearer "+key)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	_ = res.Body.Close()
	return res.StatusCode, nil
}

func TestRules_Delay(t *testing.T) {
	t.Run("should let the fake act at once and hold its answer back", func(t *testing.T) {
		// Setup
		r := newRig(t, "d1")
		sc := r.scope(t, "d1-a")
		sc.Delay(t, http.MethodPost, "/items/*", 300*time.Millisecond, Times(1))

		// Action
		start := time.Now()
		status, err := r.do(t.Context(), t, http.MethodPost, "d1-a", "SLOW")
		took := time.Since(start)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNoContent, status)
		require.GreaterOrEqual(t, took, 300*time.Millisecond)
		sc.ExpectEvent[ItemCreated](t, nameIs[ItemCreated]("SLOW"))
	})

	t.Run("should act on a request whose caller gave up before the answer", func(t *testing.T) {
		// Setup
		r := newRig(t, "d2")
		sc := r.scope(t, "d2-a")
		sc.Delay(t, http.MethodPost, "/items/*", time.Minute, Times(1))
		ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
		defer cancel()

		// Action
		_, err := r.do(ctx, t, http.MethodPost, "d2-a", "LOST")

		// Assert
		require.True(t, errors.Is(err, context.DeadlineExceeded), "the caller should time out, got %v", err)
		sc.ExpectEvent[ItemCreated](t, nameIs[ItemCreated]("LOST"))
	})

	t.Run("should answer a refusal After the delay without reaching the fake", func(t *testing.T) {
		// Setup
		r := newRig(t, "d3")
		sc := r.scope(t, "d3-a")
		sc.Fail(t, http.MethodPost, "/items/*", http.StatusServiceUnavailable, After(300*time.Millisecond), Times(1))

		// Action
		start := time.Now()
		status, err := r.do(t.Context(), t, http.MethodPost, "d3-a", "REFUSED")
		took := time.Since(start)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusServiceUnavailable, status)
		require.GreaterOrEqual(t, took, 300*time.Millisecond)
		sc.ExpectNoEvent[ItemCreated](t, nameIs[ItemCreated]("REFUSED"))
	})
}
