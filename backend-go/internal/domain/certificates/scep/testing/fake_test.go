package sceptest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/models"
)

type fakeFixtures struct{ s *FakeStore }

func (f fakeFixtures) config(withConfig, allowRenewal bool) *uuid.UUID {
	if !withConfig {
		return nil
	}
	id := uuid.New()
	f.s.PutConfig(models.Config{ID: id, AllowCertBasedRenewal: allowRenewal, IncludeCACertInResponse: true, RACertificate: "ra certificate"})
	return &id
}

func (f fakeFixtures) Profile(_ *testing.T, enrollmentType string, withConfig, allowRenewal bool) (uuid.UUID, string) {
	id, project := uuid.New(), uuid.NewString()
	f.s.PutProfile(models.Profile{ID: id, ProjectID: project, EnrollmentType: enrollmentType, ConfigID: f.config(withConfig, allowRenewal)})
	return id, project
}

func (f fakeFixtures) Binding(_ *testing.T, profileID uuid.UUID, withConfig bool) uuid.UUID {
	appID := uuid.New()
	f.s.PutBinding(appID, profileID, models.ApplicationBinding{ConfigID: f.config(withConfig, false)})
	return appID
}

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, fakeFixtures{s: s})
}
