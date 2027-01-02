package pkisynctest

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/store"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// CertificateFixture is a certificate row seeded into a store.
type CertificateFixture struct {
	models.Certificate
	ProfileID   *uuid.UUID
	ProfileName *string
	NotBefore   time.Time
	CreatedAt   time.Time
	Metadata    []models.MetadataFilter
}

// ApplicationFixture is an application with the certificate profiles attached to it.
type ApplicationFixture struct {
	models.Application
	ProfileIDs   []uuid.UUID
	ProfileSlugs []string
}

func (f *FakeStore) AddApplication(a ApplicationFixture) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.applications[a.ID] = a
	for i, id := range a.ProfileIDs {
		if i < len(a.ProfileSlugs) {
			f.profileSlugs[id] = a.ProfileSlugs[i]
		}
	}
}

func (f *FakeStore) AddStandaloneCertificate(c CertificateFixture) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if c.ProfileID != nil {
		if slug, ok := f.profileSlugs[*c.ProfileID]; ok {
			c.ProfileName = &slug
		}
	}
	f.certificates[c.ID] = c
}

func (c CertificateFixture) field(name string) (string, bool) {
	switch name {
	case "commonName":
		return c.CommonName, true
	case "serialNumber":
		return c.SerialNumber, true
	case "status":
		return string(c.Status), true
	case "friendlyName":
		if c.FriendlyName != nil {
			return *c.FriendlyName, true
		}
	case "altNames":
		if c.AltNames != nil {
			return *c.AltNames, true
		}
	}
	return "", false
}

func likeMatches(pattern, value string) bool {
	var b strings.Builder
	b.WriteString("^")
	for _, r := range pattern {
		switch r {
		case '%':
			b.WriteString(".*")
		case '_':
			b.WriteString(".")
		default:
			b.WriteString(regexp.QuoteMeta(string(r)))
		}
	}
	b.WriteString("$")
	return regexp.MustCompile(b.String()).MatchString(value)
}

func filterValues(v any) []string {
	if list, ok := v.([]any); ok {
		out := make([]string, 0, len(list))
		for _, item := range list {
			out = append(out, fmt.Sprint(item))
		}
		return out
	}
	return []string{fmt.Sprint(v)}
}

// passes evaluates one permission filter the way SQL does: a comparison with NULL is never true.
func (c CertificateFixture) passes(field string, f casl.FieldFilter) bool {
	if f.Value == nil {
		return true
	}
	value, present := c.field(field)
	switch f.Operator {
	case "IS NULL":
		return !present
	case "IS NOT NULL":
		return present
	}
	if !present {
		return false
	}
	pattern := fmt.Sprint(f.Value)
	if f.IsPattern {
		pattern = strings.ReplaceAll(pattern, "*", "%")
	}
	switch f.Operator {
	case "!=":
		return value != fmt.Sprint(f.Value)
	case "LIKE":
		return likeMatches(pattern, value)
	case "NOT LIKE":
		return !likeMatches(pattern, value)
	case "IN":
		return slices.Contains(filterValues(f.Value), value)
	case "NOT IN":
		return !slices.Contains(filterValues(f.Value), value)
	default:
		return value == fmt.Sprint(f.Value)
	}
}

func (c CertificateFixture) passesRule(rule casl.FieldFilters) bool {
	for field, filters := range rule {
		for _, f := range filters {
			if !c.passes(field, f) {
				return false
			}
		}
	}
	return true
}

func (c CertificateFixture) readable(read store.ReadFilter) bool {
	if read == nil {
		return true
	}
	if len(read.Allow) > 0 {
		allowed := false
		for _, rule := range read.Allow {
			allowed = allowed || c.passesRule(rule)
		}
		if !allowed {
			return false
		}
	}
	for _, rule := range read.Forbid {
		if !c.passesRule(rule) {
			return false
		}
	}
	return true
}

func (c CertificateFixture) hasMetadata(m models.MetadataFilter) bool {
	for _, own := range c.Metadata {
		if own.Key == m.Key && (m.Value == nil || (own.Value != nil && *own.Value == *m.Value)) {
			return true
		}
	}
	return false
}

func (c CertificateFixture) matches(filters *models.Filters, scope store.MatchScope, read store.ReadFilter, now time.Time) bool {
	if c.ProjectID != scope.ProjectID || c.ApplicationID == nil || *c.ApplicationID != scope.ApplicationID {
		return false
	}
	if c.Status != models.CertificateActive || !c.NotAfter.After(now) || c.RenewedByCertificateID != nil || c.DeletedAt != nil {
		return false
	}
	if filters != nil {
		if filters.CertificateOrderIDs != nil && !slices.Contains(filters.CertificateOrderIDs, c.OrderID) {
			return false
		}
		if filters.ProfileIDs != nil && (c.ProfileID == nil || !slices.Contains(filters.ProfileIDs, *c.ProfileID)) {
			return false
		}
		if filters.Metadata != nil {
			if len(filters.Metadata) == 0 {
				return false
			}
			for _, m := range filters.Metadata {
				if !c.hasMetadata(m) {
					return false
				}
			}
		}
	}
	return c.readable(read)
}

func (f *FakeStore) matching(filters *models.Filters, scope store.MatchScope, read store.ReadFilter) []CertificateFixture {
	now := time.Now()
	var out []CertificateFixture
	for _, c := range f.certificates {
		if c.matches(filters, scope, read, now) {
			out = append(out, c)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CommonName < out[j].CommonName })
	return out
}

func (f *FakeStore) MatchCertificates(_ context.Context, filters *models.Filters, scope store.MatchScope, read store.ReadFilter, offset, limit int) ([]models.MatchedCertificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	found := f.matching(filters, scope, read)
	offset = min(offset, len(found))
	found = found[offset:]
	if limit > 0 && limit < len(found) {
		found = found[:limit]
	}
	out := make([]models.MatchedCertificate, 0, len(found))
	for _, c := range found {
		out = append(out, models.MatchedCertificate{
			ID: c.ID, CommonName: c.CommonName, SerialNumber: c.SerialNumber, NotAfter: c.NotAfter, OrderID: c.OrderID, ProfileName: c.ProfileName,
		})
	}
	return out, nil
}

func (f *FakeStore) CountMatchingCertificates(_ context.Context, filters *models.Filters, scope store.MatchScope, read store.ReadFilter) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.matching(filters, scope, read)), nil
}

func (f *FakeStore) ReadableCertificateIDs(_ context.Context, projectID string, ids []uuid.UUID, read store.ReadFilter) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []uuid.UUID{}
	for _, id := range ids {
		if c, ok := f.certificates[id]; ok && c.ProjectID == projectID && c.readable(read) {
			out = append(out, id)
		}
	}
	return out, nil
}

func (f *FakeStore) LatestCertificatesByOrderIDs(_ context.Context, scope store.MatchScope, orderIDs []uuid.UUID, read store.ReadFilter) ([]models.CertificateOrder, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	latest := map[uuid.UUID]CertificateFixture{}
	newer := func(a, b CertificateFixture) bool {
		if (a.DeletedAt == nil) != (b.DeletedAt == nil) {
			return a.DeletedAt == nil
		}
		if !a.NotBefore.Equal(b.NotBefore) {
			return a.NotBefore.After(b.NotBefore)
		}
		return a.CreatedAt.After(b.CreatedAt)
	}
	for _, c := range f.certificates {
		if c.ProjectID != scope.ProjectID || c.ApplicationID == nil || *c.ApplicationID != scope.ApplicationID ||
			!slices.Contains(orderIDs, c.OrderID) || !c.readable(read) {
			continue
		}
		if current, ok := latest[c.OrderID]; !ok || newer(c, current) {
			latest[c.OrderID] = c
		}
	}
	out := make([]models.CertificateOrder, 0, len(latest))
	for _, c := range latest {
		out = append(out, models.CertificateOrder{OrderID: c.OrderID, CommonName: c.CommonName, AltNames: c.AltNames})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].OrderID.String() < out[j].OrderID.String() })
	return out, nil
}

func (f *FakeStore) FindCertificates(_ context.Context, projectID string, ids []uuid.UUID) ([]models.Certificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.Certificate{}
	for _, id := range ids {
		if c, ok := f.certificates[id]; ok && c.ProjectID == projectID {
			out = append(out, c.Certificate)
		}
	}
	return out, nil
}

func (f *FakeStore) ListLinks(_ context.Context, syncID uuid.UUID) ([]models.CertificateLink, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []models.CertificateLink{}
	for _, l := range f.links {
		if l.SyncID != syncID {
			continue
		}
		certificateID := l.CertificateID
		var files []string
		if list, ok := l.Metadata["files"].([]any); ok {
			for _, file := range list {
				files = append(files, fmt.Sprint(file))
			}
		}
		out = append(out, models.CertificateLink{
			ID: l.ID, SyncID: l.SyncID, CertificateID: &certificateID, SyncStatus: l.Status, LastSyncMessage: l.LastSyncMessage,
			LastSyncedAt: l.LastSyncedAt, CreatedAt: l.CreatedAt, UpdatedAt: l.UpdatedAt, ExternalIdentifier: l.ExternalIdentifier,
			DeliveredFiles: files,
		})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out, nil
}

func (f *FakeStore) AddLinks(_ context.Context, syncID uuid.UUID, certificateIDs []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	pending := string(models.CertificateSyncPending)
	for _, id := range certificateIDs {
		link := models.SyncedCertificate{ID: uuid.New(), SyncID: syncID, CertificateID: id, Status: &pending, CreatedAt: now, UpdatedAt: now}
		deleted := false
		if c, ok := f.certificates[id]; ok {
			commonName, serial, orderID, status, notAfter := c.CommonName, c.SerialNumber, c.OrderID, string(c.Status), c.NotAfter
			link.CommonName, link.SerialNumber, link.OrderID, link.CertificateStatus, link.NotAfter = &commonName, &serial, &orderID, &status, &notAfter
			link.AltNames = c.AltNames
			deleted = c.DeletedAt != nil
		}
		f.links = append(f.links, LinkedCertificate{SyncedCertificate: link, Deleted: deleted})
	}
	return nil
}

func (f *FakeStore) RemoveLinks(_ context.Context, syncID uuid.UUID, certificateIDs []uuid.UUID) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	kept := f.links[:0]
	for _, l := range f.links {
		if l.SyncID != syncID || !slices.Contains(certificateIDs, l.CertificateID) {
			kept = append(kept, l)
		}
	}
	f.links = kept
	return nil
}

func (f *FakeStore) UpdateFilters(_ context.Context, syncID uuid.UUID, filters *models.Filters) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.syncs[syncID]
	if !ok {
		return nil
	}
	s.Filters = filters
	s.UpdatedAt = time.Now()
	f.syncs[syncID] = s
	return nil
}

func (f *FakeStore) FindApplication(_ context.Context, id uuid.UUID) (*models.Application, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	a, ok := f.applications[id]
	if !ok {
		return nil, nil //nolint:nilnil // absent application
	}
	app := a.Application
	return &app, nil
}

func (f *FakeStore) ApplicationProfileIDs(_ context.Context, applicationID uuid.UUID) ([]uuid.UUID, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.applications[applicationID].ProfileIDs), nil
}
