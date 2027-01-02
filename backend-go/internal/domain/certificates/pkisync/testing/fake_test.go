package pkisynctest_test

import (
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
