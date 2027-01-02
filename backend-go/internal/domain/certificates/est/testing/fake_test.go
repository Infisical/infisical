package esttest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/models"
)

type fakeFixtures struct{ s *FakeStore }

func config(hash string, enabled bool) *models.Config {
	if hash == "" {
		return nil
	}
	return models.RestoreConfig(models.ConfigRecord{Enabled: enabled, HashedPassphrase: hash})
}

func (f fakeFixtures) Profile(_ *testing.T, enrollmentType, hash string) (uuid.UUID, string) {
	id, project := uuid.New(), uuid.NewString()
	f.s.PutProfile(models.Profile{ID: id, ProjectID: project, EnrollmentType: enrollmentType, Config: config(hash, true)})
	return id, project
}

func (f fakeFixtures) Binding(_ *testing.T, profileID uuid.UUID, hash string) uuid.UUID {
	appID := uuid.New()
	b := models.ApplicationBinding{Config: config(hash, true)}
	if b.Config != nil {
		id := uuid.New()
		b.ConfigID = &id
	}
	f.s.PutBinding(appID, profileID, b)
	return appID
}

func (f fakeFixtures) Template(_ *testing.T, hash string, enabled bool) (uuid.UUID, string) {
	id, project := uuid.New(), uuid.NewString()
	f.s.PutTemplate(models.Template{ID: id, ProjectID: project, CaID: uuid.New(), Config: config(hash, enabled)})
	return id, project
}

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, fakeFixtures{s: s})
}
