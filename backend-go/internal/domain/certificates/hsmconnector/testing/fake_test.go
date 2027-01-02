package hsmconnectortest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), func(*testing.T) Fixture {
		return Fixture{ProjectID: uuid.NewString(), GatewayPoolID: uuid.New()}
	})
}
