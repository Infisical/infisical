package pgtx_test

import (
	"context"
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type counter struct{ n int }

func newRunner(c *counter) pgtx.Runner[*counter] {
	return pgtx.NewInMemoryRunner(c, func() func() {
		saved := c.n
		return func() { c.n = saved }
	})
}

func TestInMemoryRunner_CommitsAndRunsAfterCommit(t *testing.T) {
	c := &counter{}
	after := 0

	err := newRunner(c).Run(context.Background(), func(_ context.Context, s *counter, tx *pgtx.Tx) error {
		s.n++
		tx.AfterCommit(func(context.Context) { after++ })
		return nil
	})

	if err != nil || c.n != 1 || after != 1 {
		t.Fatalf("err=%v n=%d after=%d, want nil 1 1", err, c.n, after)
	}
}

func TestInMemoryRunner_RestoresAndSkipsAfterCommitOnError(t *testing.T) {
	c := &counter{}
	after := 0
	boom := errors.New("boom")

	err := newRunner(c).Run(context.Background(), func(_ context.Context, s *counter, tx *pgtx.Tx) error {
		s.n++
		tx.AfterCommit(func(context.Context) { after++ })
		return boom
	})

	if !errors.Is(err, boom) || c.n != 0 || after != 0 {
		t.Fatalf("err=%v n=%d after=%d, want boom 0 0", err, c.n, after)
	}
}

func TestInMemoryRunner_WithinJoinsOuterTransaction(t *testing.T) {
	c := &counter{}
	r := newRunner(c)
	after := 0
	boom := errors.New("boom")

	err := r.Run(context.Background(), func(ctx context.Context, _ *counter, tx *pgtx.Tx) error {
		if err := r.Within(tx).Run(ctx, func(_ context.Context, s *counter, inner *pgtx.Tx) error {
			s.n++
			inner.AfterCommit(func(context.Context) { after++ })
			return nil
		}); err != nil {
			return err
		}
		return boom
	})

	if !errors.Is(err, boom) || c.n != 0 || after != 0 {
		t.Fatalf("err=%v n=%d after=%d, want boom 0 0: the joined work must roll back with the outer one", err, c.n, after)
	}
}
