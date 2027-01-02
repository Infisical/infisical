package projecttemplatetest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), func(*testing.T) uuid.UUID { return uuid.New() })
}
