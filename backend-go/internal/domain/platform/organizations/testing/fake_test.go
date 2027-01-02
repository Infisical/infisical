package organizationstest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, func(_ *testing.T, seed Seed) uuid.UUID { return fake.Add(seed) })
}
