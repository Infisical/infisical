package accesstokenqueuetest

import (
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/accesstokenqueue/store"
)

// RunStoreContract is the behavior every store.Store must have. newServiceToken
// creates a never-used service token and returns its ID.
func RunStoreContract(t *testing.T, s store.Store, newServiceToken func(t *testing.T) string) {
	t.Helper()

	t.Run("a new token was never used", func(t *testing.T) {
		got, err := s.FindServiceTokenLastUsed(t.Context(), newServiceToken(t))
		if err != nil || got != nil {
			t.Fatalf("got %v, %v; want nil, nil", got, err)
		}
	})

	t.Run("marking a token stamps only that token", func(t *testing.T) {
		used, untouched := newServiceToken(t), newServiceToken(t)
		at := time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)
		if err := s.MarkServiceTokenUsed(t.Context(), used, at); err != nil {
			t.Fatalf("MarkServiceTokenUsed: %v", err)
		}
		got, err := s.FindServiceTokenLastUsed(t.Context(), used)
		if err != nil || got == nil || !got.Equal(at) {
			t.Fatalf("got %v, %v; want %v", got, err, at)
		}
		if other, err := s.FindServiceTokenLastUsed(t.Context(), untouched); err != nil || other != nil {
			t.Fatalf("another token was stamped: %v, %v", other, err)
		}
	})

	t.Run("marking a deleted token is not an error", func(t *testing.T) {
		const missing = "00000000-0000-0000-0000-000000000000"
		if err := s.MarkServiceTokenUsed(t.Context(), missing, time.Now()); err != nil {
			t.Fatalf("MarkServiceTokenUsed: %v", err)
		}
		if got, err := s.FindServiceTokenLastUsed(t.Context(), missing); err != nil || got != nil {
			t.Fatalf("got %v, %v; want nil, nil", got, err)
		}
	})
}
