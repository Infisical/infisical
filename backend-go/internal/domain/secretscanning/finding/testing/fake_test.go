package testing_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/finding/store"
	findingtest "github.com/infisical/api/internal/domain/secretscanning/finding/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	s := findingtest.NewFakeStore()
	inTx := func(ctx context.Context, work func(context.Context, store.Store) error) error { return work(ctx, s) }
	findingtest.RunStoreContract(t, s, s, func(*testing.T) string { return uuid.NewString() }, inTx)
}
