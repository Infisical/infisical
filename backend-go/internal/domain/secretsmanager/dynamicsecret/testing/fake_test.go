package dynamicsecrettest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFake(), func(*testing.T) Folder { return Folder{OrgID: uuid.New(), ID: uuid.New()} })
}
