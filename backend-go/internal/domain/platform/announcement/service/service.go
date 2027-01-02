package service

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"regexp"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/announcement/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	recentLimit = 5
	gracePeriod = 7 * 24 * time.Hour
	cacheKey    = "announcements:recent"
	cacheTTL    = time.Hour
	emptyTTL    = 5 * time.Minute
)

var assetName = regexp.MustCompile(`^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$`)

type Users interface {
	FindUserState(context.Context, uuid.UUID) (*models.UserState, error)
	MarkSeen(context.Context, uuid.UUID, string) (*models.UserState, error)
}

type Cache interface {
	LookupItem(context.Context, string) (string, bool, error)
	SetItemWithExpiry(context.Context, string, time.Duration, string) error
}

type Source interface {
	FetchRecent(context.Context) ([]models.Announcement, error)
}

type Deps struct {
	Users      Users
	Cache      Cache
	Contentful Source
	Bundle     fs.FS
	Enabled    bool
	Now        func() time.Time
}

type Service struct {
	deps               Deps
	log                *slog.Logger
	loadBundle         sync.Once
	bundled            []entry
	reportedFetchError atomic.Bool
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	d := *deps
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Service{deps: d, log: logger}
}

func (s *Service) ListRecent(ctx context.Context, id uuid.UUID) ([]models.Announcement, *string, error) {
	user, err := s.deps.Users.FindUserState(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	var lastSeen *string
	if user != nil {
		lastSeen = user.LastSeen
		if s.deps.Now().Sub(user.CreatedAt) < gracePeriod {
			return []models.Announcement{}, lastSeen, nil
		}
	}
	return s.getRecent(ctx), lastSeen, nil
}

func (s *Service) MarkSeen(ctx context.Context, id uuid.UUID, announcement string) (*string, error) {
	user, err := s.deps.Users.MarkSeen(ctx, id, announcement)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, errutil.NotFound("User not found")
	}
	return user.LastSeen, nil
}

func (s *Service) OpenAsset(ctx context.Context, name string) (io.ReadCloser, error) {
	if !assetName.MatchString(name) {
		return nil, errutil.NotFound("Asset not found")
	}
	f, err := s.deps.Bundle.Open("images/" + name)
	if err != nil {
		return nil, errutil.NotFound("Asset not found")
	}
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		if err := f.Close(); err != nil {
			s.log.WarnContext(ctx, "announcements: could not close asset", "error", err)
		}
		return nil, errutil.NotFound("Asset not found")
	}
	return f, nil
}

func (s *Service) getRecent(ctx context.Context) []models.Announcement {
	if !s.deps.Enabled {
		return []models.Announcement{}
	}
	s.loadBundle.Do(func() { s.readBundle(ctx) })
	if s.bundled != nil {
		return toModels(s.bundled[:min(recentLimit, len(s.bundled))])
	}
	raw, ok, err := s.deps.Cache.LookupItem(ctx, cacheKey)
	if err != nil {
		s.log.WarnContext(ctx, "announcements: cache read failed", "error", err)
	} else if ok {
		entries, err := parseEntries([]byte(raw))
		if err == nil {
			return toModels(entries)
		}
		s.log.WarnContext(ctx, "announcements: cache parse failed", "error", err)
	}
	rows, err := s.deps.Contentful.FetchRecent(ctx)
	if err != nil {
		if !s.reportedFetchError.Swap(true) {
			s.log.WarnContext(ctx, "announcements: Contentful request failed; serving an empty list", "error", err)
		}
		rows = nil
	} else {
		s.reportedFetchError.Store(false)
	}
	if rows == nil {
		rows = []models.Announcement{}
	}
	ttl := cacheTTL
	if len(rows) == 0 {
		ttl = emptyTTL
	}
	data, err := json.Marshal(fromModels(rows))
	if err == nil {
		err = s.deps.Cache.SetItemWithExpiry(ctx, cacheKey, ttl, string(data))
	}
	if err != nil {
		s.log.WarnContext(ctx, "announcements: cache write failed", "error", err)
	}
	return rows
}

func (s *Service) readBundle(ctx context.Context) {
	raw, err := fs.ReadFile(s.deps.Bundle, "announcements.json")
	if err == nil {
		s.bundled, err = parseEntries(raw)
	}
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			s.log.WarnContext(ctx, "announcements: could not load bundle", "error", err)
		}
		return
	}
	for i := range s.bundled {
		s.bundled[i].Link = sanitizeLink(s.bundled[i].Link)
	}
}
