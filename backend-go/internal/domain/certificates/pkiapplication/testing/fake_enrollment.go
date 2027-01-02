package pkiapplicationtest

import (
	"context"
	"maps"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
)

type fakeEnrollment struct {
	api     map[uuid.UUID]models.APIEnrollment
	est     map[uuid.UUID]models.ESTEnrollment
	acme    map[uuid.UUID]models.ACMEEnrollment
	scep    map[uuid.UUID]models.SCEPEnrollment
	caTypes map[uuid.UUID]models.CAType
}

func newFakeEnrollment() fakeEnrollment {
	return fakeEnrollment{
		api: map[uuid.UUID]models.APIEnrollment{}, est: map[uuid.UUID]models.ESTEnrollment{},
		acme: map[uuid.UUID]models.ACMEEnrollment{}, scep: map[uuid.UUID]models.SCEPEnrollment{},
		caTypes: map[uuid.UUID]models.CAType{},
	}
}

func (e fakeEnrollment) copy() fakeEnrollment {
	return fakeEnrollment{api: maps.Clone(e.api), est: maps.Clone(e.est), acme: maps.Clone(e.acme), scep: maps.Clone(e.scep), caTypes: maps.Clone(e.caTypes)}
}

// SetProfileCAType records the type of the certificate authority a profile issues from.
func (f *FakeStore) SetProfileCAType(profileID uuid.UUID, caType models.CAType) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state.enrollment.caTypes[profileID] = caType
}

// ESTEnrollment returns a stored EST config, for asserting state.
func (f *FakeStore) ESTEnrollment(id uuid.UUID) (models.ESTEnrollment, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e, ok := f.state.enrollment.est[id]
	return e, ok
}

func (f *FakeStore) FindProfileLink(_ context.Context, applicationID, profileID uuid.UUID) (*models.Profile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, link := range f.state.links[applicationID] {
		if link.ProfileID == profileID {
			profile := f.state.profiles[profileID]
			link.ProfileSlug, link.ProfileDescription = profile.slug, profile.description
			return &link, nil
		}
	}
	return nil, nil
}

func (f *FakeStore) ProfileCAType(_ context.Context, profileID uuid.UUID) (models.CAType, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if t, ok := f.state.enrollment.caTypes[profileID]; ok {
		return t, nil
	}
	return "internal", nil
}

func (f *FakeStore) SetProfileEnrollment(_ context.Context, linkID uuid.UUID, method string, configID *uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for appID, links := range f.state.links {
		for i := range links {
			if links[i].LinkID != linkID {
				continue
			}
			switch method {
			case models.EnrollmentMethodAPI:
				links[i].APIConfigID = configID
			case models.EnrollmentMethodEST:
				links[i].EstConfigID = configID
			case models.EnrollmentMethodACME:
				links[i].AcmeConfigID = configID
			case models.EnrollmentMethodSCEP:
				links[i].ScepConfigID = configID
			}
			f.state.links[appID] = links
		}
	}
	return nil
}

func (f *FakeStore) DeleteEnrollment(_ context.Context, method string, configID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch method {
	case models.EnrollmentMethodAPI:
		delete(f.state.enrollment.api, configID)
	case models.EnrollmentMethodEST:
		delete(f.state.enrollment.est, configID)
	case models.EnrollmentMethodACME:
		delete(f.state.enrollment.acme, configID)
	case models.EnrollmentMethodSCEP:
		delete(f.state.enrollment.scep, configID)
	}
	return nil
}

func (f *FakeStore) FindAPIEnrollment(_ context.Context, id uuid.UUID) (*models.APIEnrollment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if e, ok := f.state.enrollment.api[id]; ok {
		return &e, nil
	}
	return nil, nil
}

func (f *FakeStore) CreateAPIEnrollment(_ context.Context, _ uuid.UUID, e models.APIEnrollment) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e.ID = uuid.New()
	f.state.enrollment.api[e.ID] = e
	return e.ID, nil
}

func (f *FakeStore) UpdateAPIEnrollment(_ context.Context, e models.APIEnrollment) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.state.enrollment.api[e.ID]; ok {
		f.state.enrollment.api[e.ID] = e
	}
	return nil
}

func (f *FakeStore) CreateESTEnrollment(_ context.Context, _ uuid.UUID, e models.ESTEnrollment) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e.ID, e.KeepCAChain = uuid.New(), false
	f.state.enrollment.est[e.ID] = e
	return e.ID, nil
}

func (f *FakeStore) UpdateESTEnrollment(_ context.Context, e models.ESTEnrollment) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	stored, ok := f.state.enrollment.est[e.ID]
	if !ok {
		return nil
	}
	if e.KeepCAChain {
		e.EncryptedCAChain = stored.EncryptedCAChain
	}
	e.KeepCAChain = false
	f.state.enrollment.est[e.ID] = e
	return nil
}

func (f *FakeStore) FindACMEEnrollment(_ context.Context, id uuid.UUID) (*models.ACMEEnrollment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if e, ok := f.state.enrollment.acme[id]; ok {
		return &e, nil
	}
	return nil, nil
}

func (f *FakeStore) CreateACMEEnrollment(_ context.Context, _ uuid.UUID, e models.ACMEEnrollment) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e.ID = uuid.New()
	f.state.enrollment.acme[e.ID] = e
	return e.ID, nil
}

func (f *FakeStore) UpdateACMEEnrollment(_ context.Context, e models.ACMEEnrollment) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if stored, ok := f.state.enrollment.acme[e.ID]; ok {
		stored.SkipDNSOwnershipVerification, stored.SkipEabBinding = e.SkipDNSOwnershipVerification, e.SkipEabBinding
		f.state.enrollment.acme[e.ID] = stored
	}
	return nil
}

func (f *FakeStore) SetACMEEabSecret(_ context.Context, id uuid.UUID, encryptedEabSecret []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if stored, ok := f.state.enrollment.acme[id]; ok {
		stored.EncryptedEabSecret = encryptedEabSecret
		f.state.enrollment.acme[id] = stored
	}
	return nil
}

func (f *FakeStore) FindSCEPEnrollment(_ context.Context, id uuid.UUID) (*models.SCEPEnrollment, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e, ok := f.state.enrollment.scep[id]
	if !ok {
		return nil, nil
	}
	return &e, nil
}

func (f *FakeStore) CreateSCEPEnrollment(_ context.Context, _ uuid.UUID, e models.SCEPEnrollment) (uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e.ID = uuid.New()
	f.state.enrollment.scep[e.ID] = e
	return e.ID, nil
}

func (f *FakeStore) UpdateSCEPEnrollment(_ context.Context, e models.SCEPEnrollment) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	stored, ok := f.state.enrollment.scep[e.ID]
	if !ok {
		return nil
	}
	e.RACertificate, e.RACertExpiresAt, e.EncryptedRAPrivateKey = stored.RACertificate, stored.RACertExpiresAt, stored.EncryptedRAPrivateKey
	f.state.enrollment.scep[e.ID] = e
	return nil
}
