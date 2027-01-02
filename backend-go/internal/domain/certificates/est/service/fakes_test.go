package service_test

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/service"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeDeps struct {
	mu         sync.Mutex
	estAllowed bool
	active     map[uuid.UUID]*service.CA
	versions   map[uuid.UUID][]service.CA
	chainPEM   string
	stored     []service.StoredCertificate
	issued     []byte
	signed     []service.SignInput
}

func newFakeDeps() *fakeDeps {
	return &fakeDeps{estAllowed: true, active: map[uuid.UUID]*service.CA{}, versions: map[uuid.UUID][]service.CA{}}
}

func (f *fakeDeps) ActiveCertificate(_ context.Context, caID uuid.UUID) (*service.CA, error) {
	return f.active[caID], nil
}

func (f *fakeDeps) Certificates(_ context.Context, caID uuid.UUID) ([]service.CA, error) {
	return f.versions[caID], nil
}

func (f *fakeDeps) AllowsEST(context.Context, string) (bool, error) { return f.estAllowed, nil }

func (f *fakeDeps) FindBySerial(context.Context, uuid.UUID, []string) ([]service.StoredCertificate, error) {
	return f.stored, nil
}

func (f *fakeDeps) DecryptCAChain(context.Context, string, []byte) (string, error) {
	return f.chainPEM, nil
}

func (f *fakeDeps) Sign(_ context.Context, in service.SignInput) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.issued == nil {
		return nil, errutil.NotImplemented("EST enrollment is not available yet")
	}
	f.signed = append(f.signed, in)
	return f.issued, nil
}
