package projectkeytest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStoreContract(t *testing.T) {
	db := NewFakeStore()
	RunStoreContract(t, db, Fixtures{
		Project: func(_ *testing.T) (string, uuid.UUID) {
			id, org := uuid.NewString(), uuid.New()
			db.SetProjectOrg(id, org)
			return id, org
		},
		User: func(_ *testing.T, publicKey string) uuid.UUID {
			id := uuid.New()
			db.SetSenderPublicKey(id, publicKey)
			return id
		},
	})
}
