package proxiedservicetest

import (
	"strconv"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
)

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	n := 0
	next := func(prefix string) string {
		n++
		return prefix + "-" + strconv.Itoa(n)
	}
	RunStoreContract(t, s, Fixtures{
		NewFolder: func(*testing.T) (string, string, string) {
			return next("folder"), next("project"), "dev"
		},
		SeedService: func(_ *testing.T, folderID, projectID, environmentSlug, name, hostPattern string) string {
			id := next("service")
			s.Seed(models.ServiceRecord{
				ID: id, Name: name, HostPattern: hostPattern, IsEnabled: true, FolderID: folderID,
				ProjectID: projectID, EnvironmentSlug: environmentSlug,
			}, nil)
			return id
		},
	})
}
