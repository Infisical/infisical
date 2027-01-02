package instancetest

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/instance/store"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	inTx := func(ctx context.Context, work func(context.Context, store.Store) error) error { return work(ctx, fake) }
	RunStoreContract(t, fake, inTx, func(*testing.T) string { return uuid.NewString() })
}
