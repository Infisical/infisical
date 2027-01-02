// Package identityauthtest provides the in-memory auth method stores and the contract every
// store must pass.
package identityauthtest

import (
	"context"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/store"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// versions hands out the row versions and timestamps a fake store stamps on what it writes.
type versions struct {
	mu  sync.Mutex
	seq int
}

// stamp gives the record a new version, as a write to Postgres gives the row a new xmin.
func (v *versions) stamp(base *mi.AuthMethodConfigRecord, created bool) {
	v.seq++
	now := time.Unix(0, 0).Add(time.Duration(v.seq) * time.Millisecond)
	if created {
		base.CreatedAt = now
	}
	base.UpdatedAt = now
	base.Version = strconv.Itoa(v.seq)
}

func errStale() error {
	return errutil.Conflict("The identity's authentication settings was changed by another request while this one was in progress. Try again.")
}

func errGone() error {
	return errutil.NotFound("The identity's auth method was deleted by another request while this one was in progress.")
}

// FakeStore is an in-memory store.Store for one auth method. base reads the shared record of a
// config and withBase returns the config with that record replaced, which is how the fake stamps
// versions and timestamps the way Postgres does.
type FakeStore[Model any] struct {
	versions
	rows     map[string]*Model // by identity
	base     func(*Model) mi.AuthMethodConfigRecord
	withBase func(*Model, mi.AuthMethodConfigRecord) *Model
}

func newFakeStore[Model any](base func(*Model) mi.AuthMethodConfigRecord, withBase func(*Model, mi.AuthMethodConfigRecord) *Model) *FakeStore[Model] {
	return &FakeStore[Model]{rows: map[string]*Model{}, base: base, withBase: withBase}
}

// copyOf keeps callers from changing a stored config through the pointer they hold.
func (f *FakeStore[Model]) copyOf(m *Model) *Model {
	return f.withBase(m, f.base(m))
}

func (f *FakeStore[Model]) FindByIdentityID(_ context.Context, identityID string, _ pgtx.ReadFrom) (*Model, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, err := uuid.Parse(identityID); err != nil {
		return nil, nil //nolint:nilnil // see store.Store
	}
	id := identityID
	if m, ok := f.rows[id]; ok {
		return f.copyOf(m), nil
	}
	return nil, nil //nolint:nilnil // see store.Store
}

func (f *FakeStore[Model]) Insert(_ context.Context, auth *Model) (*Model, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	base := f.base(auth)
	if _, taken := f.rows[base.IdentityID]; taken {
		return nil, errutil.DatabaseErr("Failed to query auth method")
	}
	f.stamp(&base, true)
	f.rows[base.IdentityID] = f.withBase(auth, base)
	return f.copyOf(f.rows[base.IdentityID]), nil
}

func (f *FakeStore[Model]) Update(_ context.Context, auth *Model) (*Model, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	base := f.base(auth)
	stored, ok := f.rows[base.IdentityID]
	if !ok || f.base(stored).ID != base.ID {
		return nil, errGone()
	}
	if f.base(stored).Version != base.Version {
		return nil, errStale()
	}
	base.CreatedAt = f.base(stored).CreatedAt
	f.stamp(&base, false)
	f.rows[base.IdentityID] = f.withBase(auth, base)
	return f.copyOf(f.rows[base.IdentityID]), nil
}

func (f *FakeStore[Model]) DeleteByIdentityID(_ context.Context, identityID string) (*Model, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, err := uuid.Parse(identityID); err != nil {
		return nil, nil //nolint:nilnil // see store.Store
	}
	id := identityID
	m, ok := f.rows[id]
	if !ok {
		return nil, nil //nolint:nilnil // see store.Store
	}
	delete(f.rows, id)
	return m, nil
}

// Snapshot returns a func that puts the store back as it is now, for pgtx.NewInMemoryRunner.
func (f *FakeStore[Model]) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	saved := make(map[string]*Model, len(f.rows))
	for id, m := range f.rows {
		saved[id] = m
	}
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.rows = saved
	}
}

var _ store.AWSStore = (*FakeStore[models.AWSAuth])(nil)

func NewFakeAWSStore() *FakeStore[models.AWSAuth] {
	return newFakeStore(
		func(a *models.AWSAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.AWSAuth, base mi.AuthMethodConfigRecord) *models.AWSAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreAWSAuth(&rec)
		})
}

var _ store.GCPStore = (*FakeStore[models.GCPAuth])(nil)

func NewFakeGCPStore() *FakeStore[models.GCPAuth] {
	return newFakeStore(
		func(a *models.GCPAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.GCPAuth, base mi.AuthMethodConfigRecord) *models.GCPAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreGCPAuth(&rec)
		})
}

var _ store.AzureStore = (*FakeStore[models.AzureAuth])(nil)

func NewFakeAzureStore() *FakeStore[models.AzureAuth] {
	return newFakeStore(
		func(a *models.AzureAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.AzureAuth, base mi.AuthMethodConfigRecord) *models.AzureAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreAzureAuth(&rec)
		})
}

var _ store.AliCloudStore = (*FakeStore[models.AliCloudAuth])(nil)

func NewFakeAliCloudStore() *FakeStore[models.AliCloudAuth] {
	return newFakeStore(
		func(a *models.AliCloudAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.AliCloudAuth, base mi.AuthMethodConfigRecord) *models.AliCloudAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreAliCloudAuth(&rec)
		})
}

var _ store.OCIStore = (*FakeStore[models.OCIAuth])(nil)

func NewFakeOCIStore() *FakeStore[models.OCIAuth] {
	return newFakeStore(
		func(a *models.OCIAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.OCIAuth, base mi.AuthMethodConfigRecord) *models.OCIAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreOCIAuth(&rec)
		})
}

var _ store.JWTStore = (*FakeStore[models.JWTAuth])(nil)

func NewFakeJWTStore() *FakeStore[models.JWTAuth] {
	return newFakeStore(
		func(a *models.JWTAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.JWTAuth, base mi.AuthMethodConfigRecord) *models.JWTAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreJWTAuth(&rec)
		})
}

var _ store.OIDCStore = (*FakeStore[models.OIDCAuth])(nil)

func NewFakeOIDCStore() *FakeStore[models.OIDCAuth] {
	return newFakeStore(
		func(a *models.OIDCAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.OIDCAuth, base mi.AuthMethodConfigRecord) *models.OIDCAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreOIDCAuth(&rec)
		})
}

var _ store.KubernetesStore = (*FakeStore[models.KubernetesAuth])(nil)

func NewFakeKubernetesStore() *FakeStore[models.KubernetesAuth] {
	return newFakeStore(
		func(a *models.KubernetesAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.KubernetesAuth, base mi.AuthMethodConfigRecord) *models.KubernetesAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreKubernetesAuth(&rec)
		})
}

var _ store.TLSCertStore = (*FakeStore[models.TLSCertAuth])(nil)

func NewFakeTLSCertStore() *FakeStore[models.TLSCertAuth] {
	return newFakeStore(
		func(a *models.TLSCertAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.TLSCertAuth, base mi.AuthMethodConfigRecord) *models.TLSCertAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreTLSCertAuth(&rec)
		})
}

var _ store.SPIFFEStore = (*FakeSPIFFEStore)(nil)

// FakeSPIFFEStore adds the cached bundle write to the shared fake.
type FakeSPIFFEStore struct {
	*FakeStore[models.SPIFFEAuth]
}

func NewFakeSPIFFEStore() *FakeSPIFFEStore {
	return &FakeSPIFFEStore{newFakeStore(
		func(a *models.SPIFFEAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.SPIFFEAuth, base mi.AuthMethodConfigRecord) *models.SPIFFEAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreSPIFFEAuth(&rec)
		})}
}

func (f *FakeSPIFFEStore) UpdateCachedBundle(_ context.Context, id string, encryptedBundle []byte, refreshedAt time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for identityID, stored := range f.rows {
		rec := stored.Record()
		if rec.ID != id {
			continue
		}
		rec.EncryptedCachedBundleJWKS, rec.CachedBundleLastRefreshedAt = encryptedBundle, &refreshedAt
		f.stamp(&rec.AuthMethodConfigRecord, false)
		f.rows[identityID] = models.RestoreSPIFFEAuth(&rec)
	}
	return nil
}

var _ store.LDAPStore = (*FakeStore[models.LDAPAuth])(nil)

func NewFakeLDAPStore() *FakeStore[models.LDAPAuth] {
	return newFakeStore(
		func(a *models.LDAPAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
		func(a *models.LDAPAuth, base mi.AuthMethodConfigRecord) *models.LDAPAuth {
			rec := a.Record()
			rec.AuthMethodConfigRecord = base
			return models.RestoreLDAPAuth(&rec)
		})
}
