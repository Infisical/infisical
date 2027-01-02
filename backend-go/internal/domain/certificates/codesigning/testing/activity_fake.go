package codesigningtest

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
)

func (f *FakeStore) activityRows(projectID string, signerIDs []uuid.UUID, w models.ActivityWindow) []models.SignerPeriodActivity {
	layout := "2006-01"
	if w.Daily {
		layout = "2006-01-02"
	}
	type key struct {
		signerID uuid.UUID
		period   string
	}
	counts := map[key]models.ActivityCount{}
	var order []key
	for _, op := range f.operations {
		if op.ProjectID != projectID || op.CreatedAt.Before(w.Start) || op.CreatedAt.After(w.End) {
			continue
		}
		if signerIDs != nil && !containsID(signerIDs, op.SignerID) {
			continue
		}
		k := key{op.SignerID, op.CreatedAt.UTC().Format(layout)}
		c, seen := counts[k]
		switch op.Status {
		case models.OperationSuccess:
			c.Success++
		case models.OperationFailed, models.OperationDenied:
			c.Failed++
		default:
			continue
		}
		if !seen {
			order = append(order, k)
		}
		counts[k] = c
	}
	out := make([]models.SignerPeriodActivity, len(order))
	for i, k := range order {
		out[i] = models.SignerPeriodActivity{SignerID: k.signerID, Period: k.period, ActivityCount: counts[k]}
	}
	return out
}

func (f *FakeStore) ActivityTrend(_ context.Context, projectID string, signerIDs []uuid.UUID, w models.ActivityWindow) (map[string]models.ActivityCount, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	counts := map[string]models.ActivityCount{}
	for _, row := range f.activityRows(projectID, signerIDs, w) {
		c := counts[row.Period]
		c.Success += row.Success
		c.Failed += row.Failed
		counts[row.Period] = c
	}
	return counts, nil
}

func (f *FakeStore) ActivityBySigner(_ context.Context, projectID string, signerIDs []uuid.UUID, w models.ActivityWindow) ([]models.SignerPeriodActivity, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.activityRows(projectID, signerIDs, w), nil
}

func (f *FakeStore) SignerNames(_ context.Context, projectID string, signerIDs []uuid.UUID) ([]models.SignerName, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []models.SignerName
	for _, rec := range f.signers {
		if rec.ProjectID == projectID && (signerIDs == nil || containsID(signerIDs, rec.ID)) {
			out = append(out, models.SignerName{ID: rec.ID, Name: rec.Name})
		}
	}
	return out, nil
}
