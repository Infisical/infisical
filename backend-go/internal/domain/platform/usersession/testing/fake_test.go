package usersessiontest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), uuid.NewString(), uuid.NewString())
}
