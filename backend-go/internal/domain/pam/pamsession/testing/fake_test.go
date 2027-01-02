package pamsessiontest

import (
	"testing"

	"github.com/google/uuid"
)

func TestFakeStore_Contract(t *testing.T) {
	sessions := NewFakeStore()
	RunStoreContract(t, sessions, NewFakeChunkStore(sessions), Fixtures{
		NewProject: func(*testing.T) (string, uuid.UUID) {
			project, org := uuid.NewString(), uuid.New()
			sessions.AddProject(project, org)
			return project, org
		},
		NewAccount: func(*testing.T, string) (uuid.UUID, uuid.UUID) {
			account, folder := uuid.New(), uuid.New()
			sessions.AddAccount(account, folder, true)
			return account, folder
		},
		NewGateway: func(*testing.T, uuid.UUID) (uuid.UUID, string) {
			id := uuid.New()
			sessions.AddGateway(id, "gateway-"+id.String()[:8], nil)
			return id, "gateway-" + id.String()[:8]
		},
		NewUser: func(*testing.T) uuid.UUID { return uuid.New() },
	})
}
