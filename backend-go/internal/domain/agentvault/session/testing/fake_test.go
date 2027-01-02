package sessiontest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, Fixtures{
		NewProject:  func(*testing.T) string { return uuid.NewString() },
		NewIdentity: func(*testing.T, string, string) uuid.UUID { return uuid.New() },
		AddSession:  func(_ *testing.T, seed Seed) { fake.Add(seed) },
	})
}
