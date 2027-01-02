package approvalstest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStores_Contract(t *testing.T) {
	stores := NewFake().Stores()
	RunStoreContract(t, &stores, func(*testing.T) Fixture {
		return Fixture{
			ProjectID: uuid.NewString(), OrgID: uuid.NewString(), ScopeID: uuid.NewString(), ConnectionID: uuid.NewString(),
			UserIDs: [3]string{uuid.NewString(), uuid.NewString(), uuid.NewString()},
		}
	})
}
