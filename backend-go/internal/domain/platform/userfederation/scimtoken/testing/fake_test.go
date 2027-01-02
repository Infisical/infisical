package scimtokentest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStores_Contract(t *testing.T) {
	newOrg := func(*testing.T) uuid.UUID { return uuid.New() }
	RunTokenStoreContract(t, NewFakeTokenStore(), newOrg)
	RunEventStoreContract(t, NewFakeEventStore(), newOrg)
}
