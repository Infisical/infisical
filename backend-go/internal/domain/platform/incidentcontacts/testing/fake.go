// Package incidentcontactstest has the in-memory incident contact store and the contract every store passes.
package incidentcontactstest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/incidentcontacts/models"
)

type FakeStore struct {
	mu       sync.Mutex
	contacts []models.Record
	// rootOf maps a sub-organization to its root organization.
	rootOf map[uuid.UUID]uuid.UUID
}

func NewFakeStore() *FakeStore { return &FakeStore{rootOf: map[uuid.UUID]uuid.UUID{}} }

func (f *FakeStore) NewOrg() uuid.UUID { return uuid.New() }

func (f *FakeStore) NewSubOrg(rootOrgID uuid.UUID) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	subOrgID := uuid.New()
	f.rootOf[subOrgID] = rootOrgID
	return subOrgID
}

// Emails lists an organization's addresses, for asserting state after a refused change.
func (f *FakeStore) Emails(orgID uuid.UUID) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	emails := []string{}
	for _, contact := range f.contacts {
		if contact.OrgID == orgID {
			emails = append(emails, contact.Email)
		}
	}
	return emails
}

func (f *FakeStore) ListByOrg(_ context.Context, orgID uuid.UUID) ([]*models.Contact, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	contacts := []*models.Contact{}
	for _, contact := range f.contacts {
		if contact.OrgID == orgID {
			contacts = append(contacts, models.Restore(contact))
		}
	}
	return contacts, nil
}

func (f *FakeStore) FindByEmail(_ context.Context, orgID uuid.UUID, email string) (*models.Contact, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, contact := range f.contacts {
		if contact.OrgID == orgID && contact.Email == email {
			return models.Restore(contact), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}

func (f *FakeStore) CountInOrgTree(_ context.Context, rootOrgID uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, contact := range f.contacts {
		if contact.OrgID == rootOrgID || f.rootOf[contact.OrgID] == rootOrgID {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) Insert(_ context.Context, contact *models.Contact) (*models.Contact, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.contacts = append(f.contacts, contact.Record())
	return models.Restore(contact.Record()), nil
}

func (f *FakeStore) Delete(_ context.Context, orgID, id uuid.UUID) (*models.Contact, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i, contact := range f.contacts {
		if contact.OrgID == orgID && contact.ID == id {
			f.contacts = append(f.contacts[:i], f.contacts[i+1:]...)
			return models.Restore(contact), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}
