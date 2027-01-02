// Package acmetest provides the in-memory Store and the contract every Store must pass.
package acmetest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
	"github.com/infisical/api/internal/domain/certificates/acme/store"
)

// FakeStore is an in-memory store.Store. Profiles maps a profile to its project, which the
// Postgres store reads from pki_certificate_profiles.
type FakeStore struct {
	mu         sync.Mutex
	Profiles   map[uuid.UUID]string
	accounts   map[uuid.UUID]models.AccountRecord
	orders     map[uuid.UUID]models.OrderRecord
	orderAuths map[uuid.UUID][]uuid.UUID
	auths      map[uuid.UUID]models.AuthorizationRecord
	challenges map[uuid.UUID]models.Challenge
	seq        int
}

var _ store.Store = (*FakeStore)(nil)

func NewFakeStore() *FakeStore {
	return &FakeStore{
		Profiles: map[uuid.UUID]string{}, accounts: map[uuid.UUID]models.AccountRecord{},
		orders: map[uuid.UUID]models.OrderRecord{}, orderAuths: map[uuid.UUID][]uuid.UUID{},
		auths: map[uuid.UUID]models.AuthorizationRecord{}, challenges: map[uuid.UUID]models.Challenge{},
	}
}

// Snapshot copies the state and returns a function restoring it, for pgtx.NewInMemoryRunner.
func (f *FakeStore) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	accounts, orders, auths, challenges := cloneMap(f.accounts), cloneMap(f.orders), cloneMap(f.auths), cloneMap(f.challenges)
	orderAuths := map[uuid.UUID][]uuid.UUID{}
	for k, v := range f.orderAuths {
		orderAuths[k] = append([]uuid.UUID(nil), v...)
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.accounts, f.orders, f.auths, f.challenges, f.orderAuths = accounts, orders, auths, challenges, orderAuths
	}
}

func cloneMap[K comparable, V any](m map[K]V) map[K]V {
	out := make(map[K]V, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func (f *FakeStore) tick() time.Time {
	f.seq++
	return time.Now().Add(time.Duration(f.seq) * time.Millisecond)
}

func (f *FakeStore) CreateAccount(_ context.Context, account *models.Account) (*models.Account, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := account.Record()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.accounts[rec.ID] = rec
	return models.RestoreAccount(rec), nil
}

func (f *FakeStore) FindAccount(_ context.Context, profileID, accountID uuid.UUID) (*models.Account, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.accounts[accountID]; ok && rec.ProfileID == profileID {
		return models.RestoreAccount(rec), nil
	}
	return nil, nil
}

func (f *FakeStore) FindAccountByKey(_ context.Context, profileID uuid.UUID, alg, thumbprint string, appProfileID *uuid.UUID) (*models.Account, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.accounts {
		sameApp := (rec.ApplicationProfileID == nil && appProfileID == nil) ||
			(rec.ApplicationProfileID != nil && appProfileID != nil && *rec.ApplicationProfileID == *appProfileID)
		if rec.ProfileID == profileID && rec.Alg == alg && rec.PublicKeyThumbprint == thumbprint && sameApp {
			return models.RestoreAccount(rec), nil
		}
	}
	return nil, nil
}

func (f *FakeStore) CreateOrder(_ context.Context, order *models.Order, auths []*models.Authorization) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := order.Record()
	rec.CreatedAt = f.tick()
	rec.UpdatedAt = rec.CreatedAt
	f.orders[rec.ID] = rec
	for _, a := range auths {
		f.auths[a.ID()] = a.Record()
		f.orderAuths[rec.ID] = append(f.orderAuths[rec.ID], a.ID())
		for _, c := range a.Challenges() {
			f.challenges[c.ID] = c
		}
	}
	return nil
}

func (f *FakeStore) orderAuthorizations(orderID uuid.UUID) []models.OrderAuthorization {
	var out []models.OrderAuthorization
	for _, id := range f.orderAuths[orderID] {
		a := f.auths[id]
		out = append(out, models.OrderAuthorization{
			ID: a.ID, IdentifierType: a.IdentifierType, IdentifierValue: a.IdentifierValue, Wildcard: a.Wildcard, ExpiresAt: a.ExpiresAt,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].IdentifierValue < out[j].IdentifierValue })
	return out
}

func (f *FakeStore) FindOrder(_ context.Context, accountID, orderID uuid.UUID) (*models.Order, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.orders[orderID]
	if !ok || rec.AccountID != accountID || len(f.orderAuths[orderID]) == 0 {
		return nil, nil
	}
	return models.RestoreOrder(rec, f.orderAuthorizations(orderID)), nil
}

func (f *FakeStore) LockOrder(_ context.Context, orderID uuid.UUID) (*models.Order, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.orders[orderID]; ok {
		return models.RestoreOrder(rec, nil), nil
	}
	return nil, nil
}

func (f *FakeStore) ListOrderIDs(_ context.Context, accountID uuid.UUID) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var recs []models.OrderRecord
	for _, rec := range f.orders {
		if rec.AccountID == accountID {
			recs = append(recs, rec)
		}
	}
	sort.Slice(recs, func(i, j int) bool { return recs[i].CreatedAt.After(recs[j].CreatedAt) })
	ids := []uuid.UUID{}
	for _, rec := range recs {
		ids = append(ids, rec.ID)
	}
	return ids, nil
}

func (f *FakeStore) UpdateOrderStatus(_ context.Context, orderID uuid.UUID, change store.OrderStatusChange) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.orders[orderID]
	if !ok {
		return nil
	}
	rec.Status = change.Status
	if change.CertificateID != nil {
		rec.CertificateID = change.CertificateID
	}
	if change.Error != nil {
		rec.Error = change.Error
	}
	rec.UpdatedAt = f.tick()
	f.orders[orderID] = rec
	return nil
}

func (f *FakeStore) challengesOf(authID uuid.UUID) []models.Challenge {
	var out []models.Challenge
	for _, c := range f.challenges {
		if c.AuthID == authID {
			out = append(out, c)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Type > out[j].Type })
	return out
}

func (f *FakeStore) FindAuthorization(_ context.Context, accountID, authID uuid.UUID) (*models.Authorization, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.auths[authID]
	if !ok || rec.AccountID != accountID {
		return nil, nil
	}
	return models.RestoreAuthorization(rec, f.challengesOf(authID)), nil
}

func (f *FakeStore) FindChallenge(_ context.Context, accountID, authID, challengeID uuid.UUID) (*models.Challenge, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.challenges[challengeID]
	if !ok || c.AuthID != authID || f.auths[authID].AccountID != accountID {
		return nil, nil
	}
	return &c, nil
}

func (f *FakeStore) FindChallengeTarget(_ context.Context, challengeID uuid.UUID) (*models.ChallengeTarget, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.challenges[challengeID]
	if !ok {
		return nil, nil
	}
	a := f.auths[c.AuthID]
	acc := f.accounts[a.AccountID]
	return &models.ChallengeTarget{
		Challenge: c, AuthStatus: a.Status, AuthToken: a.Token, AuthExpiresAt: a.ExpiresAt,
		IdentifierType: a.IdentifierType, IdentifierValue: a.IdentifierValue,
		AccountID: acc.ID, AccountThumbprint: acc.PublicKeyThumbprint, ProfileID: acc.ProfileID, ProjectID: f.Profiles[acc.ProfileID],
	}, nil
}

func (f *FakeStore) SetChallengeStatus(_ context.Context, challengeID uuid.UUID, status models.ChallengeStatus) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if c, ok := f.challenges[challengeID]; ok {
		c.Status = status
		f.challenges[challengeID] = c
	}
	return nil
}

func (f *FakeStore) MarkChallengeValid(_ context.Context, challengeID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.settleChallenge(challengeID, models.ChallengeValid, models.AuthValid)
}

func (f *FakeStore) MarkChallengeInvalid(_ context.Context, challengeID uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.settleChallenge(challengeID, models.ChallengeInvalid, models.AuthInvalid)
}

func (f *FakeStore) settleChallenge(challengeID uuid.UUID, cs models.ChallengeStatus, as models.AuthStatus) error {
	c, ok := f.challenges[challengeID]
	if !ok {
		return nil
	}
	c.Status = cs
	if cs == models.ChallengeValid {
		now := time.Now()
		c.ValidatedAt = &now
	}
	f.challenges[challengeID] = c
	auth := f.auths[c.AuthID]
	if auth.Status != models.AuthPending {
		return nil
	}
	auth.Status = as
	f.auths[c.AuthID] = auth
	for orderID, authIDs := range f.orderAuths {
		order := f.orders[orderID]
		if order.Status != models.OrderPending || !containsID(authIDs, auth.ID) {
			continue
		}
		if as == models.AuthInvalid {
			order.Status = models.OrderInvalid
		} else if f.allValid(authIDs) {
			order.Status = models.OrderReady
		}
		f.orders[orderID] = order
	}
	return nil
}

func (f *FakeStore) allValid(authIDs []uuid.UUID) bool {
	for _, id := range authIDs {
		if f.auths[id].Status != models.AuthValid {
			return false
		}
	}
	return true
}

func containsID(ids []uuid.UUID, id uuid.UUID) bool {
	for _, x := range ids {
		if x == id {
			return true
		}
	}
	return false
}
