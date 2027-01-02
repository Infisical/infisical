package accounttemplatetest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), func(*testing.T) string { return uuid.NewString() })
}
