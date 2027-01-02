// Package useraccounttest holds the in-memory user store for unit tests and the contract every
// store.Store implementation must pass.
package useraccounttest

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/infisical/api/internal/domain/platform/useraccount/store"
	"slices"
	"strings"
	"sync"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type FakeStore struct {
	mu    sync.Mutex
	users map[string]models.Record
	keys  map[string]models.KeyMaterial
	srp   map[string]SrpState

	passwordKeys map[string]string
	aliases      map[string][]string
}

// SrpState is the part of a user's key material only the SRP handshake touches.
type SrpState struct {
	Verifier         *string
	ClientPublicKey  string
	ServerPrivateKey string
}

func NewFakeStore() *FakeStore {
	return &FakeStore{users: map[string]models.Record{}, keys: map[string]models.KeyMaterial{}, srp: map[string]SrpState{}, passwordKeys: map[string]string{}, aliases: map[string][]string{}}
}

// Seed stores a user as another writer (signup) would have.
func (f *FakeStore) Seed(rec models.Record, keys models.KeyMaterial) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.users[rec.ID] = rec
	f.keys[rec.ID] = keys
	f.srp[rec.ID] = SrpState{}
}

// SeedVerifier gives a seeded user the SRP verifier signup would have stored.
func (f *FakeStore) SeedVerifier(userID, verifier string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.srp[userID] = SrpState{Verifier: &verifier}
}

func (f *FakeStore) Srp(userID string) SrpState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.srp[userID]
}

func (f *FakeStore) FindByID(_ context.Context, userID string, _ pgtx.ReadFrom) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.users[userID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.AuthMethods = slices.Clone(rec.AuthMethods)
	return models.Restore(rec), nil
}

func (f *FakeStore) FindProfile(_ context.Context, userID string) (*models.Profile, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.users[userID]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	rec.HashedPassword = nil
	return &models.Profile{User: rec, Keys: f.keys[userID]}, nil
}

func (f *FakeStore) save(user *models.User, change func(stored *models.Record, changed models.Record)) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	stored, ok := f.users[user.ID()]
	if !ok {
		return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
	}
	change(&stored, user.Record())
	f.users[user.ID()] = stored
	return models.Restore(stored), nil
}

func (f *FakeStore) SaveName(_ context.Context, user *models.User) (*models.User, error) {
	return f.save(user, func(stored *models.Record, changed models.Record) {
		stored.FirstName, stored.LastName = changed.FirstName, changed.LastName
	})
}

func (f *FakeStore) SaveDevices(_ context.Context, user *models.User) (*models.User, error) {
	return f.save(user, func(stored *models.Record, changed models.Record) {
		stored.Devices = slices.Clone(changed.Devices)
	})
}

func (f *FakeStore) SaveAuthMethods(_ context.Context, user *models.User) (*models.User, error) {
	return f.save(user, func(stored *models.Record, changed models.Record) {
		stored.AuthMethods = slices.Clone(changed.AuthMethods)
		if user.PasswordCleared() {
			stored.HashedPassword = nil
		}
	})
}

func (f *FakeStore) Create(_ context.Context, user *models.User) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := user.Record()
	rec.ID = uuid.NewString()
	rec.CreatedAt = time.Now().UTC()
	rec.UpdatedAt = rec.CreatedAt
	rec.AuthMethods = slices.Clone(rec.AuthMethods)
	f.users[rec.ID] = rec
	f.keys[rec.ID] = models.KeyMaterial{}
	f.srp[rec.ID] = SrpState{}
	return models.Restore(rec), nil
}

func (f *FakeStore) CreatePasswordKeys(_ context.Context, user *models.User) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.passwordKeys[user.ID()] = *user.Record().HashedPassword
	return nil
}

// PasswordKeys is the hash CreatePasswordKeys stored for the user, "" when none.
func (f *FakeStore) PasswordKeys(userID string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.passwordKeys[userID]
}

func (f *FakeStore) FindByUsername(_ context.Context, username string) (*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, rec := range f.users {
		if rec.Username == username {
			rec.AuthMethods = slices.Clone(rec.AuthMethods)
			return models.Restore(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // absent row is not an error, see store.Store
}

func (f *FakeStore) ListByEmail(_ context.Context, email string, _ pgtx.ReadFrom) ([]*models.User, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var users []*models.User
	for _, rec := range f.users {
		if rec.Email != nil && *rec.Email == email {
			rec.AuthMethods = slices.Clone(rec.AuthMethods)
			users = append(users, models.Restore(rec))
		}
	}
	slices.SortFunc(users, func(a, b *models.User) int { return a.Record().CreatedAt.Compare(b.Record().CreatedAt) })
	return users, nil
}

func (f *FakeStore) ListPasswordHandshakeKeys(_ context.Context, username string) ([]models.PasswordHandshakeKeys, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var keys []models.PasswordHandshakeKeys
	for id, rec := range f.users {
		if rec.IsGhost || !strings.EqualFold(rec.Username, username) {
			continue
		}
		keys = append(keys, models.PasswordHandshakeKeys{
			UserID: id, Username: rec.Username, IsAccepted: rec.IsAccepted != nil && *rec.IsAccepted,
			AuthMethods: slices.Clone(rec.AuthMethods), Salt: f.keys[id].Salt, Verifier: f.srp[id].Verifier,
		})
	}
	slices.SortFunc(keys, func(a, b models.PasswordHandshakeKeys) int { return strings.Compare(a.UserID, b.UserID) })
	return keys, nil
}

func (f *FakeStore) SaveSrpHandshake(_ context.Context, userID, clientPublicKey, serverPrivateKey string) (*string, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	state, ok := f.srp[userID]
	if !ok {
		return nil, false, nil
	}
	state.ClientPublicKey, state.ServerPrivateKey = clientPublicKey, serverPrivateKey
	f.srp[userID] = state
	return f.keys[userID].Salt, true, nil
}

func (f *FakeStore) addFailedPasswordAttempts(userID string, next func(current int) int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.users[userID]
	if !ok {
		return
	}
	current := 0
	if rec.ConsecutiveFailedPasswordAttempts != nil {
		current = *rec.ConsecutiveFailedPasswordAttempts
	}
	current = next(current)
	rec.ConsecutiveFailedPasswordAttempts = &current
	f.users[userID] = rec
}

func (f *FakeStore) IncrementFailedPasswordAttempts(_ context.Context, userID string) error {
	f.addFailedPasswordAttempts(userID, func(current int) int { return current + 1 })
	return nil
}

func (f *FakeStore) ResetFailedPasswordAttempts(_ context.Context, userID string) error {
	f.addFailedPasswordAttempts(userID, func(int) int { return 0 })
	return nil
}

func (f *FakeStore) update(userID string, change func(rec *models.Record)) *models.User {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.users[userID]
	if !ok {
		return nil
	}
	change(&rec)
	f.users[userID] = rec
	return models.Restore(rec)
}

func (f *FakeStore) IncrementFailedMfaAttempts(_ context.Context, userID string) (*models.User, error) {
	return f.update(userID, func(rec *models.Record) {
		attempts := 1
		if rec.ConsecutiveFailedMfaAttempts != nil {
			attempts += *rec.ConsecutiveFailedMfaAttempts
		}
		rec.ConsecutiveFailedMfaAttempts = &attempts
	}), nil
}

func (f *FakeStore) SaveMfaLock(_ context.Context, user *models.User) (*models.User, error) {
	return f.save(user, func(stored *models.Record, changed models.Record) {
		stored.IsLocked, stored.TemporaryLockDateEnd = changed.IsLocked, changed.TemporaryLockDateEnd
	})
}

func (f *FakeStore) ResetMfaFailures(_ context.Context, userID string) error {
	f.update(userID, func(rec *models.Record) {
		zero := 0
		rec.ConsecutiveFailedMfaAttempts, rec.TemporaryLockDateEnd = &zero, nil
	})
	return nil
}

func (f *FakeStore) Unlock(_ context.Context, userID string) error {
	f.update(userID, func(rec *models.Record) {
		zero, unlocked := 0, false
		rec.ConsecutiveFailedMfaAttempts, rec.IsLocked, rec.TemporaryLockDateEnd = &zero, &unlocked, nil
	})
	return nil
}

func (f *FakeStore) SaveMfaSettings(_ context.Context, user *models.User) (*models.User, error) {
	return f.save(user, func(stored *models.Record, changed models.Record) {
		stored.IsMfaEnabled, stored.SelectedMfaMethod = changed.IsMfaEnabled, changed.SelectedMfaMethod
	})
}

func (f *FakeStore) ListForServerAdmin(_ context.Context, filter store.ServerAdminUserFilter) ([]*models.User, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	term := strings.ToLower(filter.SearchTerm)
	contains := func(field *string) bool { return field != nil && strings.Contains(strings.ToLower(*field), term) }
	var matches []models.Record
	for _, rec := range f.users {
		isGhost := rec.IsGhost
		isAdmin := rec.SuperAdmin != nil && *rec.SuperAdmin
		if isGhost || (filter.AdminsOnly && !isAdmin) {
			continue
		}
		// Postgres compares lower("username") with the term as typed, so an upper-case term never matches the username.
		if term == "" || contains(rec.Email) || contains(rec.FirstName) || contains(rec.LastName) ||
			strings.Contains(strings.ToLower(rec.Username), filter.SearchTerm) {
			matches = append(matches, rec)
		}
	}
	slices.SortFunc(matches, func(a, b models.Record) int { return strings.Compare(a.Username, b.Username) })
	users := []*models.User{}
	for i := filter.Offset; i < len(matches) && i < filter.Offset+filter.Limit; i++ {
		users = append(users, models.Restore(matches[i]))
	}
	return users, len(matches), nil
}

func (f *FakeStore) CountServerAdmins(_ context.Context, _ pgtx.ReadFrom) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	count := 0
	for _, rec := range f.users {
		if rec.SuperAdmin != nil && *rec.SuperAdmin {
			count++
		}
	}
	return count, nil
}

func (f *FakeStore) ListServerAdminIDs(_ context.Context, _ pgtx.ReadFrom) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ids := []string{}
	for _, rec := range f.users {
		if rec.SuperAdmin != nil && *rec.SuperAdmin {
			ids = append(ids, rec.ID)
		}
	}
	return ids, nil
}

func (f *FakeStore) SaveServerAdmin(_ context.Context, user *models.User) (*models.User, error) {
	superAdmin := user.Record().SuperAdmin
	return f.update(user.ID(), func(rec *models.Record) { rec.SuperAdmin = superAdmin }), nil
}

// SeedAlias records that the user signed in through an identity provider of aliasType.
func (f *FakeStore) SeedAlias(userID, aliasType string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.aliases[userID] = append(f.aliases[userID], aliasType)
}

func (f *FakeStore) HasAlias(_ context.Context, userID, aliasType string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Contains(f.aliases[userID], aliasType), nil
}
