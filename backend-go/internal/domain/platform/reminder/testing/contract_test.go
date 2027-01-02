package remindertest

import (
	"github.com/google/uuid"
	"testing"
)

func TestFakeStoreContract(t *testing.T) {
	f := NewFakeStore()
	id := uuid.NewString()
	scope := Scope{OrgID: uuid.NewString(), ProjectID: uuid.NewString()}
	f.AddSecret(id, scope)
	RunStoreContract(t, f, id, scope)
}
