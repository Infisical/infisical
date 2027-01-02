package appconnectiontest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeRotationStore_Contract(t *testing.T) {
	connections := NewFakeStore()
	RunRotationStoreContract(t, connections, NewFakeRotationStore(connections), uuid.New())
}
