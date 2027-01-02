package secretsharingtest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStoreContract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), Fixtures{OrgID: uuid.New(), UserID: uuid.New()})
}
