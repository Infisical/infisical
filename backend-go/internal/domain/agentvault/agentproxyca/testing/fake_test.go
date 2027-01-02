package agentproxycatest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStoreContract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), func(*testing.T) uuid.UUID { return uuid.New() })
}
