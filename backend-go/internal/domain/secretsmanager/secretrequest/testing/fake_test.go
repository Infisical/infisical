package secretrequesttest_test

import (
	"testing"

	"github.com/google/uuid"

	secretrequesttest "github.com/infisical/api/internal/domain/secretsmanager/secretrequest/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	s := secretrequesttest.NewFakeStore()
	secretrequesttest.RunStoreContract(t, s, secretrequesttest.Fixtures{
		NewOrg: func(_ *testing.T, name string) uuid.UUID {
			id := uuid.New()
			s.AddOrg(id, name)
			return id
		},
		NewUser: func(_ *testing.T, username string) uuid.UUID {
			id := uuid.New()
			s.AddUser(id, username, nil, nil)
			return id
		},
	})
}
