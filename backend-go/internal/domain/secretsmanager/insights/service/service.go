// Package service holds the insights dashboards: per-project calendars, summaries, counts, access
// volume and duplicated values, and the org-wide views over every Secret Manager project. Every use
// case is a read; most results are cached in the key store for a few minutes, under the same keys
// and JSON shapes the TypeScript pods use.
//
// Spec: backend/src/ee/services/insights/insights-service.ts.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"regexp"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cache"
	"github.com/infisical/api/internal/platform/errutil"
)

// Permission vocabulary the insights checks use.
const (
	ActionRead                    = "read"
	ActionSearchAllSecretValues   = "search-all-secret-values"
	SubjectInsights               = "insights"
	SubjectHoneyTokens            = "honey-tokens"
	planRestrictionMessage        = "Failed to access insights due to plan restriction. Upgrade your plan to access insights."
	projectVersionMessage         = "Project version not supported"
	secretValueSearchLimit        = 1000
	projectWarningsChunkSize      = 1000
	staleSecretThresholdDays      = 90
	accessVolumeDays              = 7
	staticSecretUsageWeeks        = 12
	projectCacheTTL               = 300 * time.Second
	duplicationCacheTTL           = 300 * time.Second
	orgCacheTTL                   = 900 * time.Second
	weeklyHistoryCacheTTL         = 86400 * time.Second
	orgAccessVolumeNeedsCH        = "Secret access volume requires audit logs to be stored in ClickHouse, which is not enabled on this instance"
	orgAuthMethodsNeedsCH         = "Identity authentication method usage requires audit logs to be stored in ClickHouse, which is not enabled on this instance"
	clickHouseAnalyticsNotPorted  = "Insights over audit logs stored in ClickHouse are not yet supported by this server"
	orgValueTrackingNeededMessage = "Enable org-wide secret value tracking for this organization before searching for a secret by its value"
)

// Event types whose audit logs count as reading a secret value.
var valueEventTypes = []string{
	"get-secrets", "get-secret", "dashboard-get-secret-value", "dashboard-get-secret-version-value",
	"get-secret-rotation-generated-credentials", "create-dynamic-secret-lease",
}

// secretReference matches a ${...} reference, as the TypeScript INTERPOLATION_TEST_REGEX does.
var secretReference = regexp.MustCompile(`\$\{([a-zA-Z0-9\-_.@]+(?: +[a-zA-Z0-9\-_@]+)*)\}`)

// ProjectAccess is one actor's permission in one project.
type ProjectAccess interface {
	Assert(action, subject string) error
	Can(action, subject string) bool
}

// OrgAccess is one actor's permission on the org secrets-management-insights subject.
type OrgAccess interface {
	Assert(action string) error
}

type Permissions interface {
	Project(ctx context.Context, actor *auth.Identity, projectID string) (ProjectAccess, error)
	Org(ctx context.Context, actor *auth.Identity) (OrgAccess, error)
}

type Plans interface {
	HasInsights(ctx context.Context, orgID uuid.UUID) bool
	HasHoneyTokens(ctx context.Context, orgID uuid.UUID) bool
}

// Cipher decrypts values under one data key and digests them for the blind index.
type Cipher interface {
	Decrypt(cipherText []byte) ([]byte, error)
	SecretBlindIndex(value []byte) (string, error)
}

type Keys interface {
	ProjectCipher(ctx context.Context, projectID string) (Cipher, error)
	OrgCipher(ctx context.Context, orgID uuid.UUID) (Cipher, error)
}

type Deps struct {
	Store       store.Store
	Permissions Permissions
	Plans       Plans
	Keys        Keys
	Cache       *cache.Cache
	CacheTTL    cache.TTLReader
	// AuditLogsInClickHouse is true when audit logs are read from ClickHouse rather than Postgres.
	AuditLogsInClickHouse bool
	Now                   func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

func cacheKey(scopeID, endpoint string) string {
	return fmt.Sprintf("insights-cache:%s:%s", scopeID, endpoint)
}

func (s *Service) remainingTTL(ctx context.Context, key string) int64 {
	return cache.RemainingTTL(ctx, s.deps.CacheTTL, s.logger, key)
}

// checkProject is checkInsightsPermission: the plan first, then the project permission.
func (s *Service) checkProject(ctx context.Context, actor *auth.Identity, projectID string) (ProjectAccess, error) {
	if !s.deps.Plans.HasInsights(ctx, actor.OrgID) {
		return nil, errutil.BadRequest(planRestrictionMessage)
	}
	access, err := s.deps.Permissions.Project(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := access.Assert(ActionRead, SubjectInsights); err != nil {
		return nil, err
	}
	return access, nil
}

// checkOrg is assertOrgInsightsRead: the org permission first, then the plan.
func (s *Service) checkOrg(ctx context.Context, actor *auth.Identity, action string) error {
	access, err := s.deps.Permissions.Org(ctx, actor)
	if err != nil {
		return err
	}
	if err := access.Assert(action); err != nil {
		return err
	}
	if !s.deps.Plans.HasInsights(ctx, actor.OrgID) {
		return errutil.BadRequest(planRestrictionMessage)
	}
	return nil
}

// assertSecretV2Bridge is projectBotService.getBotKey's refusal of a project the dashboards cannot read.
func (s *Service) assertSecretV2Bridge(ctx context.Context, projectID string) error {
	project, err := s.deps.Store.FindProject(ctx, projectID)
	if err != nil {
		return err
	}
	if project == nil {
		return errutil.NotFound("Project with ID '%s' not found during bot lookup. Are you sure you are using the correct project ID?", projectID)
	}
	if !project.UsesSecretV2Bridge() {
		return errutil.BadRequest(projectVersionMessage)
	}
	return nil
}

func (s *Service) folderPaths(ctx context.Context, projectID string, folderIDs []string) (map[string]string, error) {
	return s.deps.Store.FolderPaths(ctx, projectID, unique(folderIDs))
}

func pathOf(paths map[string]string, folderID string) string {
	if p, ok := paths[folderID]; ok {
		return p
	}
	return "/"
}

func unique(values []string) []string {
	seen := make(map[string]bool, len(values))
	out := make([]string, 0, len(values))
	for _, v := range values {
		if !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	return out
}

func startOfUTCDay(t time.Time) time.Time {
	t = t.UTC()
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
}

func startOfUTCWeek(t time.Time) time.Time {
	day := startOfUTCDay(t)
	return day.AddDate(0, 0, -((int(day.Weekday()) + 6) % 7))
}

// bucketStarts lists count dates, oldest first, ending at last and stepDays apart.
func bucketStarts(last time.Time, count, stepDays int) []string {
	out := make([]string, 0, count)
	for i := count - 1; i >= 0; i-- {
		out = append(out, last.AddDate(0, 0, -i*stepDays).Format(time.DateOnly))
	}
	return out
}

// accessVolumeWindow is the last seven UTC days, today included.
func accessVolumeWindow(now time.Time) (dates []string, start, end time.Time) {
	today := startOfUTCDay(now)
	return bucketStarts(today, accessVolumeDays, 1), today.AddDate(0, 0, -(accessVolumeDays - 1)),
		today.Add(24*time.Hour - time.Millisecond)
}
