package ldapconfigtest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStoreContract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), uuid.New(), uuid.New(), uuid.New(), uuid.New())
}
