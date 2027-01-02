package folderaccesstest

import (
	"github.com/google/uuid"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"testing"
)

func TestFakeStore(t *testing.T) {
	f := models.Folder{ID: uuid.New(), Environment: "dev", Path: "/nested"}
	RunStoreContract(t, NewFake("project", f), "project", f, uuid.New(), uuid.New())
}
