package pkiapplicationtest_test

import (
	"testing"

	"github.com/google/uuid"

	pkiapplicationtest "github.com/infisical/api/internal/domain/certificates/pkiapplication/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := pkiapplicationtest.NewFakeStore()
	pkiapplicationtest.RunStoreContract(t, fake, pkiapplicationtest.Fixtures{
		NewProject: func(*testing.T) (string, uuid.UUID) {
			project, org := uuid.NewString(), uuid.New()
			fake.AddProject(project, org)
			return project, org
		},
		NewProfile: func(_ *testing.T, project, slug string) uuid.UUID { return fake.AddCertificateProfile(project, slug) },
		NewUser:    func(*testing.T) uuid.UUID { return uuid.New() },
	})
}
