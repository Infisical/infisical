package emaildomaintest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	root, child, other := uuid.New(), uuid.New(), uuid.New()
	f := NewFakeStore(Organization{ID: root, Name: "Root"}, Organization{ID: child, Root: root}, Organization{ID: other})
	RunStoreContract(t, f, f.Runner(), root, child, other)
}
