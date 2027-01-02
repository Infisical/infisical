package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
)

// ActivityCache holds activity reports for a minute, shared with the TypeScript pods that use the same keys.
type ActivityCache interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
}

// ActivityTrend counts the operations per period of the range across the requested signers, or every signer the
// actor can read when none are requested.
func (s *Service) ActivityTrend(ctx context.Context, actor *auth.Identity, projectID string, r models.ActivityRange, requested []uuid.UUID) ([]models.PeriodActivity, error) {
	memberSignerIDs, err := s.deps.Permission.ProjectSigners(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	isProjectAdmin := memberSignerIDs == nil
	var signerIDs []uuid.UUID
	if requested != nil {
		signers, err := s.requestedSigners(ctx, actor, projectID, requested)
		if err != nil {
			return nil, err
		}
		signerIDs = signerIDsOf(signers)
	} else if signerIDs, err = s.readableSignerIDs(ctx, actor, projectID, memberSignerIDs); err != nil {
		return nil, err
	}

	fetch := func() ([]trendPeriodJSON, error) {
		w := models.NewActivityWindow(r, s.deps.Now())
		counts := map[string]models.ActivityCount{}
		if signerIDs == nil || len(signerIDs) > 0 {
			if counts, err = s.deps.Store.ActivityTrend(ctx, projectID, signerIDs, w); err != nil {
				return nil, err
			}
		}
		return trendToJSON(models.ActivityTrend(w, counts)), nil
	}
	cacheable := isProjectAdmin
	if requested != nil {
		cacheable = len(requested) == 1
	}
	if !cacheable {
		periods, err := fetch()
		return trendFromJSON(periods), err
	}
	cacheSignerID := ""
	if requested != nil {
		cacheSignerID = requested[0].String()
	}
	periods, err := withCache(ctx, s, keystore.PrefixSigningActivityTrend(projectID, string(r), cacheSignerID), fetch)
	return trendFromJSON(periods), err
}

// ActivityBySigner totals the operations of each requested signer, or every signer the actor can read, and charts
// them per period.
func (s *Service) ActivityBySigner(ctx context.Context, actor *auth.Identity, projectID string, r models.ActivityRange, requested []uuid.UUID, orderBy models.ActivityOrderBy, descending bool) (*models.SignerActivity, error) {
	memberSignerIDs, err := s.deps.Permission.ProjectSigners(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	isProjectAdmin := memberSignerIDs == nil
	var requestedSigners, signerIDs = []models.SignerName(nil), []uuid.UUID(nil)
	if requested != nil {
		if requestedSigners, err = s.requestedSigners(ctx, actor, projectID, requested); err != nil {
			return nil, err
		}
		signerIDs = signerIDsOf(requestedSigners)
	} else if signerIDs, err = s.readableSignerIDs(ctx, actor, projectID, memberSignerIDs); err != nil {
		return nil, err
	}

	fetch := func() (*signerActivityJSON, error) {
		w := models.NewActivityWindow(r, s.deps.Now())
		var rows []models.SignerPeriodActivity
		signers := requestedSigners
		if signerIDs == nil || len(signerIDs) > 0 {
			if rows, err = s.deps.Store.ActivityBySigner(ctx, projectID, signerIDs, w); err != nil {
				return nil, err
			}
			if requestedSigners == nil {
				if signers, err = s.deps.Store.SignerNames(ctx, projectID, signerIDs); err != nil {
					return nil, err
				}
			}
		}
		activity := models.NewSignerActivity(w, signers, rows, requested != nil, orderBy, descending)
		return signerActivityToJSON(&activity), nil
	}
	if !isProjectAdmin || requested != nil {
		activity, err := fetch()
		if err != nil {
			return nil, err
		}
		return signerActivityFromJSON(activity), nil
	}
	direction := "asc"
	if descending {
		direction = "desc"
	}
	key := keystore.PrefixSigningActivityBySigner(projectID, string(r), string(orderBy), direction)
	activity, err := withCache(ctx, s, key, fetch)
	if err != nil {
		return nil, err
	}
	return signerActivityFromJSON(activity), nil
}

// requestedSigners finds every requested signer in the project and refuses one the actor cannot read.
func (s *Service) requestedSigners(ctx context.Context, actor *auth.Identity, projectID string, ids []uuid.UUID) ([]models.SignerName, error) {
	signers, err := s.deps.Store.SignerNames(ctx, projectID, ids)
	if err != nil {
		return nil, err
	}
	found := make(map[uuid.UUID]bool, len(signers))
	for _, signer := range signers {
		found[signer.ID] = true
	}
	for _, id := range ids {
		if !found[id] {
			return nil, models.NotFoundError(id.String())
		}
	}
	for _, signer := range signers {
		readable, err := s.canRead(ctx, actor, projectID, signer.ID)
		if err != nil {
			return nil, err
		}
		if !readable {
			return nil, errutil.Forbidden("You do not have permission to read signer '%s'", signer.ID)
		}
	}
	return signers, nil
}

// readableSignerIDs narrows the signers the actor is a member of to those it can read; nil for a project admin.
func (s *Service) readableSignerIDs(ctx context.Context, actor *auth.Identity, projectID string, memberSignerIDs []uuid.UUID) ([]uuid.UUID, error) {
	if memberSignerIDs == nil {
		return nil, nil
	}
	readable := []uuid.UUID{}
	for _, id := range memberSignerIDs {
		ok, err := s.canRead(ctx, actor, projectID, id)
		if err != nil {
			return nil, err
		}
		if ok {
			readable = append(readable, id)
		}
	}
	return readable, nil
}

func (s *Service) canRead(ctx context.Context, actor *auth.Identity, projectID string, signerID uuid.UUID) (bool, error) {
	access, err := s.deps.Permission.SignerAccess(ctx, actor, projectID, signerID)
	if err != nil {
		return false, err
	}
	perm, err := models.ResolvePermission(access)
	if err != nil {
		return false, err
	}
	return perm.Can(models.ActionRead), nil
}

func signerIDsOf(signers []models.SignerName) []uuid.UUID {
	ids := make([]uuid.UUID, len(signers))
	for i, signer := range signers {
		ids[i] = signer.ID
	}
	return ids
}

// withCache reads the key, or fetches and stores the value; a cache failure falls back to fetching.
func withCache[T any](ctx context.Context, s *Service, key string, fetch func() (T, error)) (T, error) {
	if raw, err := s.deps.Cache.GetItem(ctx, key); err != nil {
		s.logger.WarnContext(ctx, "withCache: cache read failed, falling back to fetcher", slog.String("key", key), slog.Any("error", err))
	} else if raw != "" {
		var cached T
		if err := json.Unmarshal([]byte(raw), &cached); err == nil {
			return cached, nil
		}
		s.logger.WarnContext(ctx, "withCache: cache parse failed, falling back to fetcher", slog.String("key", key))
	}
	value, err := fetch()
	if err != nil {
		return value, err
	}
	encoded, err := json.Marshal(value)
	if err == nil {
		err = s.deps.Cache.SetItemWithExpiry(ctx, key, keystore.TTLSigningActivityTrend, string(encoded))
	}
	if err != nil {
		s.logger.WarnContext(ctx, "withCache: cache write failed", slog.String("key", key), slog.Any("error", err))
	}
	return value, nil
}

// The cached JSON is the TypeScript service's return value, so pods of either backend read each other's entries.
type trendPeriodJSON struct {
	Period  string `json:"period"`
	Success int    `json:"success"`
	Failed  int    `json:"failed"`
}

type signerTotalJSON struct {
	SignerID   uuid.UUID `json:"signerId"`
	SignerName string    `json:"signerName"`
	Success    int       `json:"success"`
	Failed     int       `json:"failed"`
}

type chartedPeriodJSON struct {
	Period       string            `json:"period"`
	SignerCounts map[uuid.UUID]int `json:"signerCounts"`
	OtherCount   int               `json:"otherCount"`
}

type signerActivityJSON struct {
	SignerTotals []signerTotalJSON   `json:"signerTotals"`
	Periods      []chartedPeriodJSON `json:"periods"`
}

func trendToJSON(periods []models.PeriodActivity) []trendPeriodJSON {
	out := make([]trendPeriodJSON, len(periods))
	for i, p := range periods {
		out[i] = trendPeriodJSON{Period: p.Period, Success: p.Success, Failed: p.Failed}
	}
	return out
}

func trendFromJSON(periods []trendPeriodJSON) []models.PeriodActivity {
	out := make([]models.PeriodActivity, len(periods))
	for i, p := range periods {
		out[i] = models.PeriodActivity{Period: p.Period, ActivityCount: models.ActivityCount{Success: p.Success, Failed: p.Failed}}
	}
	return out
}

func signerActivityToJSON(a *models.SignerActivity) *signerActivityJSON {
	out := &signerActivityJSON{SignerTotals: make([]signerTotalJSON, len(a.SignerTotals)), Periods: make([]chartedPeriodJSON, len(a.Periods))}
	for i, t := range a.SignerTotals {
		out.SignerTotals[i] = signerTotalJSON{SignerID: t.SignerID, SignerName: t.SignerName, Success: t.Success, Failed: t.Failed}
	}
	for i, p := range a.Periods {
		out.Periods[i] = chartedPeriodJSON{Period: p.Period, SignerCounts: p.SignerCounts, OtherCount: p.OtherCount}
	}
	return out
}

func signerActivityFromJSON(a *signerActivityJSON) *models.SignerActivity {
	out := &models.SignerActivity{SignerTotals: make([]models.SignerTotal, len(a.SignerTotals)), Periods: make([]models.ChartedPeriod, len(a.Periods))}
	for i, t := range a.SignerTotals {
		out.SignerTotals[i] = models.SignerTotal{SignerID: t.SignerID, SignerName: t.SignerName, ActivityCount: models.ActivityCount{Success: t.Success, Failed: t.Failed}}
	}
	for i, p := range a.Periods {
		counts := p.SignerCounts
		if counts == nil {
			counts = map[uuid.UUID]int{}
		}
		out.Periods[i] = models.ChartedPeriod{Period: p.Period, SignerCounts: counts, OtherCount: p.OtherCount}
	}
	return out
}
