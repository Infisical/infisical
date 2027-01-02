package accesstokenqueuetest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, func(*testing.T) string { return fake.AddServiceToken(uuid.NewString()) })
}
