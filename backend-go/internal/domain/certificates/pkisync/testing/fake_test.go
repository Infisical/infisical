package pkisynctest_test

import (
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	pkisynctest "github.com/infisical/api/internal/domain/certificates/pkisync/testing"
)

type fakeSeeder struct{ store *pkisynctest.FakeStore }

func (fakeSeeder) NewProject(*testing.T) string { return uuid.NewString() }

func (s fakeSeeder) AddSync(_ *testing.T, sy models.Sync) models.Sync {
	s.store.AddSync(sy)
	return sy
}

func (s fakeSeeder) AddCertificate(_ *testing.T, _ string, c pkisynctest.LinkedCertificate) {
	s.store.AddCertificate(c)
}

func TestFakeStoreContract(t *testing.T) {
	fake := pkisynctest.NewFakeStore()
	pkisynctest.RunStoreContract(t, fake, fakeSeeder{fake})
}

func (s fakeSeeder) AddApplication(_ *testing.T, project, name string, profiles int) pkisynctest.ApplicationFixture {
	app := pkisynctest.ApplicationFixture{Application: models.Application{ID: uuid.New(), ProjectID: project, Name: name}}
	for n := range profiles {
		app.ProfileIDs = append(app.ProfileIDs, uuid.New())
		app.ProfileSlugs = append(app.ProfileSlugs, fmt.Sprintf("%s-profile-%d", name, n+1))
	}
	s.store.AddApplication(app)
	return app
}

func (s fakeSeeder) AddStandaloneCertificate(_ *testing.T, c pkisynctest.CertificateFixture) {
	s.store.AddStandaloneCertificate(c)
}
