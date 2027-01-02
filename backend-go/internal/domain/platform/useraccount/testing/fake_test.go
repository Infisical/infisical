package useraccounttest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	id := uuid.NewString()
	fake.Seed(ContractUser(id))
	RunStoreContract(t, fake, id)
}
