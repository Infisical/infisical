package suborgtest

import (
	"testing"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
)

func TestFakeStore_Contract(t *testing.T) {
	RunStoreContract(t, NewFakeStore(), uuid.New(), accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: uuid.New()})
}
