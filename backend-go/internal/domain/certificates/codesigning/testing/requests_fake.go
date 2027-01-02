package codesigningtest

import (
	"context"
	"slices"
	"sort"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
)

// SignerRequestFixture is a signing approval request on a signer, with its optional grant and the successful
// signings made with that grant.
type SignerRequestFixture struct {
	ProjectID    string
	OrgID        uuid.UUID
	SignerID     uuid.UUID
	Status       string
	CreatedAt    time.Time
	Grant        *models.GrantOutcome
	MaxSignings  *int
	UsedSignings int
}

// SeedSignerRequest stores a signing approval request as ListRequests returns it.
func (f *FakeStore) SeedSignerRequest(in SignerRequestFixture) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	scopeType, signerID := "pki-signer", in.SignerID
	req := models.SignerRequest{
		ID: uuid.New(), ProjectID: in.ProjectID, OrganizationID: in.OrgID, RequesterName: "requester",
		RequesterEmail: "requester@example.com", Type: "cert-code-signing", Status: in.Status, CurrentStep: 1,
		RequestData: []byte(`{}`), CreatedAt: in.CreatedAt, UpdatedAt: in.CreatedAt, ScopeType: &scopeType, ScopeID: &signerID,
		UsedSignings: in.UsedSignings,
		AccessStatus: models.RequestAccessStatus(in.Status, in.Grant, time.Now()),
	}
	if g := in.Grant; g != nil {
		status := g.Status
		req.GrantStatus, req.GrantExpiresAt, req.ExpiresAt, req.MaxSignings = &status, g.ExpiresAt, g.ExpiresAt, in.MaxSignings
	}
	f.signerRequests = append(f.signerRequests, req)
	return req.ID
}

func (f *FakeStore) matchingRequests(projectID string, signerID uuid.UUID, accessStatuses []string) []models.SignerRequest {
	var out []models.SignerRequest
	for _, r := range f.signerRequests {
		if r.ProjectID != projectID || r.ScopeID == nil || *r.ScopeID != signerID {
			continue
		}
		if len(accessStatuses) > 0 && !slices.Contains(accessStatuses, r.AccessStatus) {
			continue
		}
		out = append(out, r)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.After(out[j].CreatedAt) })
	return out
}

func (f *FakeStore) ListRequests(_ context.Context, projectID string, signerID uuid.UUID, q *store.RequestQuery) ([]models.SignerRequest, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	found := f.matchingRequests(projectID, signerID, q.AccessStatuses)
	start := min(q.Offset, len(found))
	end := min(start+q.Limit, len(found))
	return append([]models.SignerRequest{}, found[start:end]...), nil
}

func (f *FakeStore) CountRequests(_ context.Context, projectID string, signerID uuid.UUID, accessStatuses []string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.matchingRequests(projectID, signerID, accessStatuses)), nil
}
