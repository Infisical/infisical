package accesscontroltest

import (
	"context"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type storedAttribute struct {
	orgID uuid.UUID
	kind  models.ActorKind
	store.ActorAttribute
}

// FakeIdentityAttributes is an in-memory store.IdentityAttributes.
type FakeIdentityAttributes struct {
	mu         sync.Mutex
	attributes []storedAttribute
}

var _ store.IdentityAttributes = (*FakeIdentityAttributes)(nil)

func NewFakeIdentityAttributes() *FakeIdentityAttributes { return &FakeIdentityAttributes{} }

func (f *FakeIdentityAttributes) NewOrg() uuid.UUID                       { return uuid.New() }
func (f *FakeIdentityAttributes) NewUser() uuid.UUID                      { return uuid.New() }
func (f *FakeIdentityAttributes) NewIdentity(uuid.UUID, string) uuid.UUID { return uuid.New() }

// Snapshot returns a function that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (f *FakeIdentityAttributes) Snapshot() (restore func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := append([]storedAttribute(nil), f.attributes...)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.attributes = saved
	}
}

func ownsAttributes(kind models.ActorKind) error {
	if kind != models.ActorUser && kind != models.ActorIdentity {
		return errutil.BadRequest("Only a user or an identity has attributes")
	}
	return nil
}

func (f *FakeIdentityAttributes) deleteLocked(orgID uuid.UUID, actor models.Actor) {
	var kept []storedAttribute
	for _, attribute := range f.attributes {
		if attribute.orgID != orgID || attribute.kind != actor.Kind || attribute.ActorID != actor.ID {
			kept = append(kept, attribute)
		}
	}
	f.attributes = kept
}

func (f *FakeIdentityAttributes) Replace(_ context.Context, orgID uuid.UUID, actor models.Actor, attributes []store.NewActorAttribute) ([]store.ActorAttribute, error) {
	if err := ownsAttributes(actor.Kind); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleteLocked(orgID, actor)
	inserted := make([]store.ActorAttribute, 0, len(attributes))
	for _, attribute := range attributes {
		row := store.ActorAttribute{ID: uuid.New(), ActorID: actor.ID, Key: attribute.Key, Value: attribute.Value}
		f.attributes = append(f.attributes, storedAttribute{orgID: orgID, kind: actor.Kind, ActorAttribute: row})
		inserted = append(inserted, row)
	}
	return inserted, nil
}

func (f *FakeIdentityAttributes) DeleteForActor(_ context.Context, orgID uuid.UUID, actor models.Actor) error {
	if err := ownsAttributes(actor.Kind); err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleteLocked(orgID, actor)
	return nil
}

func (f *FakeIdentityAttributes) ListForActors(_ context.Context, kind models.ActorKind, actorIDs []uuid.UUID, orgID *uuid.UUID, _ pgtx.ReadFrom) ([]store.ActorAttribute, error) {
	if len(actorIDs) == 0 {
		return nil, nil
	}
	if err := ownsAttributes(kind); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []store.ActorAttribute
	for _, attribute := range f.attributes {
		if attribute.kind == kind && containsID(actorIDs, attribute.ActorID) && (orgID == nil || attribute.orgID == *orgID) {
			found = append(found, attribute.ActorAttribute)
		}
	}
	return found, nil
}
