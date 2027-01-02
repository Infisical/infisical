package projectenvtest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStoreContract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), Fixtures{
		NewProject: func(*testing.T) string { return uuid.NewString() },
		NewUser:    func(*testing.T) uuid.UUID { return uuid.New() },
	})
}
