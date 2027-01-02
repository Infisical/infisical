package githuborgsynctest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStoreContract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), Fixtures{OrgA: uuid.New(), OrgB: uuid.New()})
}
