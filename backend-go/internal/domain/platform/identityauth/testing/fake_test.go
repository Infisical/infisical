package identityauthtest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeAWSStore_Contract(t *testing.T) {
	RunAWSStoreContract(t, NewFakeAWSStore(), func(*testing.T) uuid.UUID { return uuid.New() })
}
