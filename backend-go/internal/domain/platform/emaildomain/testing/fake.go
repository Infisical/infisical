package emaildomaintest

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/emaildomain/models"
	"github.com/infisical/api/internal/domain/platform/emaildomain/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Organization struct {
	ID, Root  uuid.UUID
	Name      string
	SSO, SCIM bool
}

type FakeStore struct {
	mu             sync.Mutex
	txMu           sync.Mutex
	rows           []*models.Domain
	orgs           map[uuid.UUID]Organization
	countTreeCalls int
}

func NewFakeStore(orgs ...Organization) *FakeStore {
	f := &FakeStore{orgs: map[uuid.UUID]Organization{}}
	for _, org := range orgs {
		f.orgs[org.ID] = org
	}
	return f
}

func (f *FakeStore) SetOrganization(org Organization) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.orgs[org.ID] = org
}

func (f *FakeStore) CountTreeCalls() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.countTreeCalls
}

func (f *FakeStore) Runner() pgtx.Runner[store.Store] {
	r := pgtx.NewInMemoryRunner[store.Store](f, func() func() {
		f.mu.Lock()
		snapshot := slices.Clone(f.rows)
		f.mu.Unlock()
		return func() { f.mu.Lock(); defer f.mu.Unlock(); f.rows = snapshot }
	})
	return fakeRunner{Runner: r, mu: &f.txMu}
}

type fakeRunner struct {
	pgtx.Runner[store.Store]
	mu *sync.Mutex
}

func (r fakeRunner) Run(ctx context.Context, work func(context.Context, store.Store, *pgtx.Tx) error) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.Runner.Run(ctx, work)
}

func clone(d *models.Domain) *models.Domain {
	r := d.Record()
	return models.Restore(&r)
}

func (f *FakeStore) findAll(match func(*models.Domain) bool) []*models.Domain {
	var out []*models.Domain
	for _, d := range f.rows {
		if match(d) {
			out = append(out, clone(d))
		}
	}
	return out
}
func (f *FakeStore) root(org uuid.UUID) uuid.UUID {
	if r := f.orgs[org].Root; r != uuid.Nil {
		return r
	}
	return org
}
func (f *FakeStore) ListByOrg(_ context.Context, org uuid.UUID, _ pgtx.ReadFrom) ([]*models.Domain, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.findAll(func(d *models.Domain) bool { return d.OrgID() == org }), nil
}
func (f *FakeStore) ListByRootOrgOf(_ context.Context, org uuid.UUID, _ pgtx.ReadFrom) ([]*models.Domain, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	root := f.root(org)
	return f.findAll(func(d *models.Domain) bool { return d.OrgID() == root }), nil
}
func (f *FakeStore) ListByName(_ context.Context, name string, _ pgtx.ReadFrom) ([]*models.Domain, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.findAll(func(d *models.Domain) bool { return d.Name() == name }), nil
}
func (f *FakeStore) Find(_ context.Context, id uuid.UUID, org *uuid.UUID) (*models.Domain, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, d := range f.rows {
		if d.Record().ID == id && (org == nil || d.OrgID() == *org) {
			return clone(d), nil
		}
	}
	return nil, nil
}
func (f *FakeStore) ListAdmin(_ context.Context, q store.Query) ([]store.AdminEntry, int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if q.Offset < 0 || q.Limit < 0 {
		return nil, 0, errutil.DatabaseErr("Negative pagination")
	}
	var out []store.AdminEntry
	search := strings.ToLower(q.Search)
	for _, d := range f.rows {
		org, ok := f.orgs[d.OrgID()]
		if !strings.Contains(strings.ToLower(org.Name), search) && !strings.Contains(strings.ToLower(d.Name()), search) {
			continue
		}
		entry := store.AdminEntry{Domain: clone(d)}
		if ok {
			entry.OrgName = &org.Name
		}
		out = append(out, entry)
	}
	slices.SortStableFunc(out, func(a, b store.AdminEntry) int { return cmp.Compare(a.Domain.Name(), b.Domain.Name()) })
	total := len(out)
	start := min(total, q.Offset)
	return out[start : start+min(total-start, q.Limit)], total, nil
}
func (f *FakeStore) CountVerified(_ context.Context, org uuid.UUID, _ pgtx.ReadFrom) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, d := range f.rows {
		if d.OrgID() == org && d.IsVerified() {
			n++
		}
	}
	return n, nil
}
func (f *FakeStore) CountInOrgTree(_ context.Context, org uuid.UUID) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.countTreeCalls++
	root, n := f.root(org), 0
	for _, d := range f.rows {
		if f.root(d.OrgID()) == root {
			n++
		}
	}
	return n, nil
}
func (f *FakeStore) OrgFlags(_ context.Context, ids []uuid.UUID, _ pgtx.ReadFrom) ([]store.OrgFlags, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.OrgFlags
	for _, id := range ids {
		if org, ok := f.orgs[id]; ok {
			out = append(out, store.OrgFlags{ID: id, SCIM: org.SCIM, SSO: org.SSO})
		}
	}
	return out, nil
}
func (*FakeStore) LockClaim(context.Context) error { return nil }
func (f *FakeStore) Insert(_ context.Context, d *models.Domain) (*models.Domain, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows = append(f.rows, clone(d))
	return clone(d), nil
}
func (f *FakeStore) Save(_ context.Context, d *models.Domain) (*models.Domain, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	r := d.Record()
	for i, existing := range f.rows {
		prior := existing.Record()
		if prior.ID == r.ID {
			prior.Status, prior.VerifiedAt, prior.UpdatedAt = r.Status, r.VerifiedAt, time.Now().UTC()
			f.rows[i] = models.Restore(&prior)
			return clone(f.rows[i]), nil
		}
	}
	return nil, nil
}
func (f *FakeStore) Delete(_ context.Context, id uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows = slices.DeleteFunc(f.rows, func(d *models.Domain) bool { return d.Record().ID == id })
	return nil
}
