package alertingtest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStoreContract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), Fixture{OrgID: uuid.NewString(), IntegrationID: uuid.NewString()})
}
