package projectbottest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := NewFakeStore()
	RunStoreContract(t, fake, Fixtures{
		ProjectID: func(*testing.T) string { return uuid.NewString() },
		Sender: func(*testing.T) (uuid.UUID, string) {
			id, pub := uuid.New(), "sender public key"
			fake.SetSenderPublicKey(id, pub)
			return id, pub
		},
	})
}
