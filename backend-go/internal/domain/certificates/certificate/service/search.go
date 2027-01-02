package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/domain/certificates/certificate/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// SearchInput filters the certificates of a Certificate Manager project. Empty fields add no condition.
type SearchInput struct {
	ProjectID            string
	Offset               int
	Limit                int
	Search               string
	CommonName           string
	Statuses             []models.Status
	ProfileIDs           []uuid.UUID
	CaIDs                []uuid.UUID
	ApplicationIDs       []uuid.UUID
	EnrollmentTypes      []string
	Sources              []string
	Metadata             []store.MetadataFilter
	KeyAlgorithms        []string
	ExcludeKeyAlgorithms []string
	KeySizes             []int
	SignatureAlgorithm   string
	ExtendedKeyUsage     string
	CreatedFrom          *time.Time
	CreatedTo            *time.Time
	NotBeforeFrom        *time.Time
	NotBeforeTo          *time.Time
	NotAfterFrom         *time.Time
	NotAfterTo           *time.Time
	SortBy               store.SortColumn
	SortOrder            string
}

// SearchResult is one page of certificates with the status each has at StatusAt.
type SearchResult struct {
	Certificates []*models.Details
	TotalCount   int
	StatusAt     time.Time
}

// Search lists a project's certificates. A caller whose role in every Application it filters on lets
// them read certificates there needs no project permission; otherwise the project role decides, and
// its conditions narrow the rows.
func (s *Service) Search(ctx context.Context, actor *auth.Identity, in SearchInput) (*SearchResult, error) {
	if in.ProjectID == "" {
		return nil, errutil.NotFound("Project with ID '' not found")
	}
	allowedByApplications, err := s.canReadInEveryApplication(ctx, actor, in.ProjectID, in.ApplicationIDs)
	if err != nil {
		return nil, err
	}
	statusAt := time.Now()
	q := store.SearchQuery{
		ProjectID: in.ProjectID, Search: in.Search, CommonName: in.CommonName, Statuses: in.Statuses,
		ProfileIDs: in.ProfileIDs, CaIDs: in.CaIDs, ApplicationIDs: in.ApplicationIDs, EnrollmentTypes: in.EnrollmentTypes,
		Sources: in.Sources, Metadata: in.Metadata, KeyAlgorithms: in.KeyAlgorithms,
		ExcludeKeyAlgorithms: in.ExcludeKeyAlgorithms, KeySizes: in.KeySizes, SignatureAlgorithm: in.SignatureAlgorithm,
		ExtendedKeyUsage: in.ExtendedKeyUsage, CreatedFrom: in.CreatedFrom, CreatedTo: in.CreatedTo,
		NotBeforeFrom: in.NotBeforeFrom, NotBeforeTo: in.NotBeforeTo, NotAfterFrom: in.NotAfterFrom,
		NotAfterTo: in.NotAfterTo, StatusAt: statusAt, Offset: in.Offset, Limit: in.Limit,
		SortBy: in.SortBy, Descending: in.SortOrder != "asc",
	}
	if !allowedByApplications {
		ability, err := s.deps.Permission.Certificates(ctx, actor, in.ProjectID)
		if err != nil {
			return nil, err
		}
		if err := ability.AssertAny(ActionRead); err != nil {
			return nil, err
		}
		q.Permission = ability.ReadFilters()
	}
	certs, err := s.deps.Store.Search(ctx, q)
	if err != nil {
		return nil, err
	}
	total, err := s.deps.Store.Count(ctx, q)
	if err != nil {
		return nil, err
	}
	return &SearchResult{Certificates: certs, TotalCount: total, StatusAt: statusAt}, nil
}

func (s *Service) canReadInEveryApplication(ctx context.Context, actor *auth.Identity, projectID string, applicationIDs []uuid.UUID) (bool, error) {
	if len(applicationIDs) == 0 {
		return false, nil
	}
	for _, appID := range applicationIDs {
		allowed, err := s.deps.Applications.CanActOnCertificate(ctx, actor, projectID, appID, ActionRead)
		if err != nil || !allowed {
			return false, err
		}
	}
	return true, nil
}
