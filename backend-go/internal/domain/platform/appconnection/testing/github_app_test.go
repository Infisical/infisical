package appconnectiontest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
)

func TestFakeGitHubAppStoreContract(t *testing.T) {
	apps := NewFakeGitHubAppStore()
	RunGitHubAppStoreContract(t, apps, uuid.New(), uuid.NewString(), func(app *models.GitHubApp) {
		apps.SetLinked(app.ID(), true)
	})
}
