package certificatetest

import (
	"context"
	"slices"
	"sort"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/domain/certificates/certificate/store"
)

// matches applies the filters the fake supports. Permission rules are SQL only and are not evaluated here.
func (f *FakeStore) matches(rec models.Record, q store.SearchQuery) bool {
	cert := models.Restore(rec)
	if rec.ProjectID != q.ProjectID {
		return false
	}
	if q.CommonName != "" && !strings.Contains(rec.CommonName, q.CommonName) {
		return false
	}
	if q.Search != "" {
		alt := ""
		if rec.AltNames != nil {
			alt = *rec.AltNames
		}
		found := strings.Contains(rec.CommonName, q.Search) || strings.Contains(alt, q.Search) ||
			strings.Contains(rec.SerialNumber, q.Search) || rec.ID.String() == q.Search ||
			(q.SearchFriendlyName && strings.Contains(rec.FriendlyName, q.Search))
		if !found {
			return false
		}
	}
	if len(q.Statuses) == 0 {
		if rec.DeletedAt != nil {
			return false
		}
	} else if !slices.Contains(q.Statuses, cert.CurrentStatus(q.StatusAt)) {
		return false
	}
	if q.ProfileIDs != nil && (rec.ProfileID == nil || !slices.Contains(q.ProfileIDs, *rec.ProfileID)) {
		return false
	}
	if q.CaIDs != nil && (rec.CaID == nil || !slices.Contains(q.CaIDs, *rec.CaID)) {
		return false
	}
	if len(q.ApplicationIDs) > 0 && (rec.ApplicationID == nil || !slices.Contains(q.ApplicationIDs, *rec.ApplicationID)) {
		return false
	}
	if q.KeyAlgorithms != nil && (rec.KeyAlgorithm == nil || !slices.Contains(q.KeyAlgorithms, *rec.KeyAlgorithm)) {
		return false
	}
	for _, m := range q.Metadata {
		if !slices.ContainsFunc(f.metadata[rec.ID], func(e models.MetadataEntry) bool {
			return e.Key == m.Key && (m.Value == nil || e.Value == *m.Value)
		}) {
			return false
		}
	}
	if q.CreatedFrom != nil && rec.CreatedAt.Before(*q.CreatedFrom) || q.CreatedTo != nil && rec.CreatedAt.After(*q.CreatedTo) {
		return false
	}
	return true
}

func (f *FakeStore) Search(_ context.Context, q store.SearchQuery) ([]*models.Details, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var found []models.Record
	for _, rec := range f.certs {
		if f.matches(rec, q) {
			found = append(found, rec)
		}
	}
	sort.Slice(found, func(i, j int) bool {
		a, b := found[i], found[j]
		var less, equal bool
		switch q.SortBy {
		case store.SortCreatedAt:
			less, equal = a.CreatedAt.Before(b.CreatedAt), a.CreatedAt.Equal(b.CreatedAt)
		case store.SortCommonName:
			less, equal = a.CommonName < b.CommonName, a.CommonName == b.CommonName
		default:
			less, equal = a.NotAfter.Before(b.NotAfter), a.NotAfter.Equal(b.NotAfter)
		}
		if equal {
			less = a.ID.String() < b.ID.String()
		}
		return less != q.Descending
	})
	if q.Offset >= len(found) {
		return []*models.Details{}, nil
	}
	found = found[q.Offset:]
	if q.Limit > 0 && len(found) > q.Limit {
		found = found[:q.Limit]
	}
	out := make([]*models.Details, len(found))
	for i, rec := range found {
		out[i] = f.detailsOf(rec)
	}
	return out, nil
}

func (f *FakeStore) Count(_ context.Context, q store.SearchQuery) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, rec := range f.certs {
		if f.matches(rec, q) {
			n++
		}
	}
	return n, nil
}

func (f *FakeStore) FindByIDForShare(ctx context.Context, id uuid.UUID) (*models.Certificate, error) {
	return f.FindByID(ctx, id)
}

func (f *FakeStore) SetRenewBeforeDays(_ context.Context, id uuid.UUID, days *int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.certs[id]
	if !ok {
		return nil
	}
	rec.RenewBeforeDays = days
	f.certs[id] = rec
	return nil
}

func (f *FakeStore) ReplaceMetadata(_ context.Context, certID, _ uuid.UUID, entries []models.MetadataEntry) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.metadata[certID] = append([]models.MetadataEntry(nil), entries...)
	return nil
}

func (f *FakeStore) FindOriginatingEnrollmentType(_ context.Context, certID uuid.UUID) (*string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.requests[certID].EnrollmentType, nil
}

func (f *FakeStore) CanRenewFromCsr(_ context.Context, certID uuid.UUID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.details[certID].CanRenewFromCsr, nil
}
