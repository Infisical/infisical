package onetimetokentest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), Fixtures{UserID: uuid.NewString(), OtherUserID: uuid.NewString(), OrgID: uuid.NewString()})
}
