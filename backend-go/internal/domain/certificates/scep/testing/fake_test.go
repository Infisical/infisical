package sceptest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/models"
)

type fakeFixtures struct{ s *FakeStore }

func (f fakeFixtures) config(withConfig, allowRenewal bool) *uuid.UUID {
	if !withConfig {
		return nil
	}
	id := uuid.New()
	f.s.PutConfig(models.Config{ID: id, AllowCertBasedRenewal: allowRenewal, IncludeCACertInResponse: true, RACertificate: "ra certificate", EncryptedRAKey: []byte("key"), ChallengeType: models.ChallengeStatic})
	return &id
}

func (f fakeFixtures) Profile(_ *testing.T, enrollmentType string, withConfig, allowRenewal bool) (uuid.UUID, string) {
	id, project := uuid.New(), uuid.NewString()
	f.s.PutProfile(models.Profile{ID: id, ProjectID: project, Slug: "profile", EnrollmentType: enrollmentType, ConfigID: f.config(withConfig, allowRenewal)})
	return id, project
}

func (f fakeFixtures) Binding(_ *testing.T, profileID uuid.UUID, withConfig bool) uuid.UUID {
	appID := uuid.New()
	f.s.PutBinding(appID, profileID, models.ApplicationBinding{ConfigID: f.config(withConfig, false)})
	return appID
}

func (f fakeFixtures) DynamicChallenge(_ *testing.T, configID uuid.UUID, hashedChallenge string, expiresAt time.Time) {
	f.s.PutDynamicChallenge(configID, hashedChallenge, expiresAt)
}

func (f fakeFixtures) Transaction(_ *testing.T, profileID uuid.UUID, transactionID string, expiresAt time.Time) {
	f.s.PutTransaction(profileID, transactionID, models.Transaction{SignerCertificateDER: []byte("signer"), ExpiresAt: expiresAt})
}

func TestFakeStore_Contract(t *testing.T) {
	s := NewFakeStore()
	RunStoreContract(t, s, fakeFixtures{s: s})
}
