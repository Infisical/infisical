package service

import (
	"context"
	"fmt"
	"sort"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cache"
	"github.com/infisical/api/internal/platform/errutil"
)

// UsageInsights counts the org's active dynamic secret leases and the users and identities with
// access to a Secret Manager project.
func (s *Service) UsageInsights(ctx context.Context, actor *auth.Identity) (*UsageInsights, error) {
	if err := s.checkOrg(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	var out UsageInsights
	var err error
	if out.ActiveLeases, err = s.deps.Store.CountActiveLeases(ctx, orgID); err != nil {
		return nil, err
	}
	if out.Users, err = s.deps.Store.CountProjectUsers(ctx, orgID); err != nil {
		return nil, err
	}
	if out.Identities, err = s.deps.Store.CountProjectIdentities(ctx, orgID); err != nil {
		return nil, err
	}
	return &out, nil
}

// projectWarningsChunk ranks the org's projects in cached chunks, so paging through a large org
// queries once per thousand projects.
func (s *Service) projectWarningsChunk(ctx context.Context, orgID string, index int) (projectWarningsChunk, error) {
	return cache.Get(ctx, s.deps.Cache, cache.Entry[projectWarningsChunk]{
		Key: cacheKey(orgID, fmt.Sprintf("project-warnings:chunk:%d", index)),
		TTL: orgCacheTTL,
		Load: func(ctx context.Context) (projectWarningsChunk, error) {
			staleBefore := s.deps.Now().AddDate(0, 0, -staleSecretThresholdDays)
			found, err := s.deps.Store.FindProjectWarnings(ctx, orgID, staleBefore, index*projectWarningsChunkSize, projectWarningsChunkSize, false)
			if err != nil {
				return projectWarningsChunk{}, err
			}
			return toChunk(found), nil
		},
	})
}

func toChunk(found models.ProjectWarnings) projectWarningsChunk {
	out := projectWarningsChunk{Projects: make([]ProjectWarning, 0, len(found.Projects)),
		TotalProjects: found.TotalProjects, ProjectsWithIssues: found.ProjectsWithIssues}
	for _, p := range found.Projects {
		out.Projects = append(out.Projects, ProjectWarning{
			ProjectID: p.ProjectID, ProjectName: p.ProjectName, ProjectSlug: p.ProjectSlug, TotalSecrets: p.TotalSecrets,
			SeverityScore: p.SeverityScore, Warnings: ProjectWarnings{DuplicatedSecrets: p.DuplicatedSecrets,
				StaleSecrets: p.StaleSecrets, FailedRotations: p.FailedRotations, FailedSyncs: p.FailedSyncs, OrphanedLeases: p.OrphanedLeases},
		})
	}
	return out
}

// ProjectWarnings pages through the org's Secret Manager projects, most severe first.
func (s *Service) ProjectWarnings(ctx context.Context, actor *auth.Identity, offset, limit int) (*ProjectWarningsPage, error) {
	if err := s.checkOrg(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	index := offset / projectWarningsChunkSize
	chunk, err := s.projectWarningsChunk(ctx, orgID, index)
	if err != nil {
		return nil, err
	}
	start := min(offset-index*projectWarningsChunkSize, len(chunk.Projects))
	projects := append([]ProjectWarning{}, chunk.Projects[start:min(start+limit, len(chunk.Projects))]...)
	if len(projects) < limit && len(chunk.Projects) == projectWarningsChunkSize {
		next, err := s.projectWarningsChunk(ctx, orgID, index+1)
		if err != nil {
			return nil, err
		}
		projects = append(projects, next.Projects[:min(limit-len(projects), len(next.Projects))]...)
	}
	totals := chunk
	if len(chunk.Projects) == 0 && index != 0 {
		if totals, err = s.projectWarningsChunk(ctx, orgID, 0); err != nil {
			return nil, err
		}
	}
	return &ProjectWarningsPage{Projects: projects, TotalProjects: totals.TotalProjects,
		ProjectsWithIssues: totals.ProjectsWithIssues, Offset: offset, Limit: limit}, nil
}

// OrgAccessVolume and OrgAuthMethodDistribution count across every project, which only the
// ClickHouse audit log store can answer.
func (s *Service) OrgAccessVolume(ctx context.Context, actor *auth.Identity) error {
	return s.orgAnalytics(ctx, actor, orgAccessVolumeNeedsCH)
}

func (s *Service) OrgAuthMethodDistribution(ctx context.Context, actor *auth.Identity) error {
	return s.orgAnalytics(ctx, actor, orgAuthMethodsNeedsCH)
}

func (s *Service) orgAnalytics(ctx context.Context, actor *auth.Identity, needsClickHouse string) error {
	if err := s.checkOrg(ctx, actor, ActionRead); err != nil {
		return err
	}
	if !s.deps.AuditLogsInClickHouse {
		return errutil.BadRequest("%s", needsClickHouse)
	}
	// TODO(port): audit-log-storage - countOrgEventsByDate and countOrgIdentityEventsByAuthMethod.
	return errutil.NotImplemented(clickHouseAnalyticsNotPorted)
}

// StaticSecretsUsage counts static secrets created in each of the last twelve UTC weeks. Past weeks
// cannot change, so they are cached for a day; the current week for the org cache TTL.
func (s *Service) StaticSecretsUsage(ctx context.Context, actor *auth.Identity) (*StaticSecretsUsage, error) {
	if err := s.checkOrg(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	currentWeek := startOfUTCWeek(s.deps.Now())
	windowStart := currentWeek.AddDate(0, 0, -(staticSecretUsageWeeks-1)*7)
	currentWeekStart := currentWeek.Format("2006-01-02")

	prior, err := cache.Get(ctx, s.deps.Cache, cache.Entry[[]weekCount]{
		Key: cacheKey(orgID, "static-secret-usage:history-weeks:"+currentWeekStart),
		TTL: weeklyHistoryCacheTTL,
		Load: func(ctx context.Context) ([]weekCount, error) {
			rows, err := s.deps.Store.FindSecretCreationsByWeek(ctx, orgID, windowStart, currentWeek)
			if err != nil {
				return nil, err
			}
			out := make([]weekCount, 0, len(rows))
			for _, r := range rows {
				out = append(out, weekCount{WeekStart: r.WeekStart, Count: r.Count})
			}
			return out, nil
		},
	})
	if err != nil {
		return nil, err
	}
	thisWeek, err := cache.Get(ctx, s.deps.Cache, cache.Entry[int]{
		Key: cacheKey(orgID, "static-secret-usage:current-week:"+currentWeekStart),
		TTL: orgCacheTTL,
		Load: func(ctx context.Context) (int, error) {
			return s.deps.Store.CountSecretCreations(ctx, orgID, currentWeek)
		},
	})
	if err != nil {
		return nil, err
	}
	byWeek := make(map[string]int, len(prior)+1)
	for _, w := range prior {
		byWeek[w.WeekStart] = w.Count
	}
	byWeek[currentWeekStart] = thisWeek
	out := &StaticSecretsUsage{Weeks: make([]WeekUsage, 0, staticSecretUsageWeeks)}
	for _, week := range bucketStarts(currentWeek, staticSecretUsageWeeks, 7) {
		out.Weeks = append(out.Weeks, WeekUsage{WeekStart: week, TotalSecrets: byWeek[week], IsPartial: week == currentWeekStart})
	}
	return out, nil
}

// orgValueTracking refuses an unknown org and reports whether its secrets carry org-wide digests.
func (s *Service) orgValueTracking(ctx context.Context, orgID string) (bool, error) {
	found, enabled, err := s.deps.Store.FindOrgSecretValueTracking(ctx, orgID)
	if err != nil {
		return false, err
	}
	if !found {
		return false, errutil.NotFound("Organization with ID '%s' not found", orgID)
	}
	return enabled, nil
}

// OrgSecretsDuplication groups values shared anywhere in the org, widest spread first. Before the
// org-wide digests are backfilled it answers "not tracked" rather than "no duplicates". The second
// result is the seconds the cached answer has left, or -1.
func (s *Service) OrgSecretsDuplication(ctx context.Context, actor *auth.Identity) (*OrgDuplication, int64, error) {
	if err := s.checkOrg(ctx, actor, ActionSearchAllSecretValues); err != nil {
		return nil, -1, err
	}
	orgID := actor.OrgID.String()
	tracked, err := s.orgValueTracking(ctx, orgID)
	if err != nil {
		return nil, -1, err
	}
	if !tracked {
		return &OrgDuplication{OrgWideSecretValueTrackingEnabled: false, Groups: []OrgDuplicateGroup{}}, -1, nil
	}
	key := cacheKey(orgID, "org-secrets-duplication")
	out, err := cache.Get(ctx, s.deps.Cache, cache.Entry[OrgDuplication]{
		Key: key,
		TTL: duplicationCacheTTL,
		Load: func(ctx context.Context) (OrgDuplication, error) {
			return s.loadOrgDuplication(ctx, orgID)
		},
	})
	if err != nil {
		return nil, -1, err
	}
	return &out, s.remainingTTL(ctx, key), nil
}

func (s *Service) loadOrgDuplication(ctx context.Context, orgID string) (OrgDuplication, error) {
	groups, err := s.deps.Store.FindOrgDuplicateGroups(ctx, orgID)
	if err != nil {
		return OrgDuplication{}, err
	}
	// One cipher per project: each value is encrypted under its own project's data key.
	ciphers := map[string]Cipher{}
	var kept []models.DuplicateGroup
	for _, g := range groups {
		if len(g.Secrets) == 0 {
			continue
		}
		first := g.Secrets[0]
		cipher, ok := ciphers[first.ProjectID]
		if !ok && len(first.EncryptedValue) > 0 {
			if cipher, err = s.deps.Keys.ProjectCipher(ctx, first.ProjectID); err != nil {
				return OrgDuplication{}, err
			}
			ciphers[first.ProjectID] = cipher
		}
		isReference, err := decryptsToReference(cipher, first.EncryptedValue)
		if err != nil {
			return OrgDuplication{}, err
		}
		if !isReference {
			kept = append(kept, g)
		}
	}
	paths, err := s.pathsByProject(ctx, kept)
	if err != nil {
		return OrgDuplication{}, err
	}
	out := OrgDuplication{OrgWideSecretValueTrackingEnabled: true, Groups: make([]OrgDuplicateGroup, 0, len(kept))}
	for _, g := range kept {
		projects := map[string]bool{}
		locations := map[string]bool{}
		group := OrgDuplicateGroup{Secrets: make([]OrgSecretLocation, 0, len(g.Secrets))}
		for _, sec := range g.Secrets {
			path := pathOf(paths, sec.FolderID)
			projects[sec.ProjectID] = true
			locations[sec.ProjectID+":"+sec.EnvironmentSlug+":"+path] = true
			group.Secrets = append(group.Secrets, OrgSecretLocation{Key: sec.Key, ProjectID: sec.ProjectID, ProjectName: sec.ProjectName,
				Environment: Environment{Name: sec.EnvironmentName, Slug: sec.EnvironmentSlug}, SecretPath: path})
		}
		group.ProjectCount, group.LocationCount = len(projects), len(locations)
		out.Groups = append(out.Groups, group)
	}
	sort.SliceStable(out.Groups, func(i, j int) bool {
		a, b := out.Groups[i], out.Groups[j]
		if a.ProjectCount != b.ProjectCount {
			return a.ProjectCount > b.ProjectCount
		}
		return a.LocationCount > b.LocationCount
	})
	return out, nil
}

// pathsByProject resolves folder paths project by project: a folder id only means something inside
// its own project.
func (s *Service) pathsByProject(ctx context.Context, groups []models.DuplicateGroup) (map[string]string, error) {
	byProject := map[string][]string{}
	var order []string
	for _, g := range groups {
		for _, sec := range g.Secrets {
			if _, ok := byProject[sec.ProjectID]; !ok {
				order = append(order, sec.ProjectID)
			}
			byProject[sec.ProjectID] = append(byProject[sec.ProjectID], sec.FolderID)
		}
	}
	return s.mergePaths(ctx, order, byProject)
}

func (s *Service) mergePaths(ctx context.Context, projectIDs []string, folderIDs map[string][]string) (map[string]string, error) {
	out := map[string]string{}
	for _, projectID := range projectIDs {
		paths, err := s.folderPaths(ctx, projectID, folderIDs[projectID])
		if err != nil {
			return nil, err
		}
		for id, p := range paths {
			out[id] = p
		}
	}
	return out, nil
}

// SearchByValue lists where a value is used anywhere in the org. The caller already knows the
// value; what the answer reveals is its locations, which is what Search All Secret Values grants.
func (s *Service) SearchByValue(ctx context.Context, actor *auth.Identity, secretValue string) ([]OrgSecretLocation, error) {
	if err := s.checkOrg(ctx, actor, ActionSearchAllSecretValues); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	tracked, err := s.orgValueTracking(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if !tracked {
		return nil, errutil.BadRequest(orgValueTrackingNeededMessage)
	}
	cipher, err := s.deps.Keys.OrgCipher(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	digest, err := cipher.SecretBlindIndex([]byte(secretValue))
	if err != nil {
		return nil, err
	}
	matches, err := s.deps.Store.FindSecretsByOrgDigest(ctx, orgID, digest, secretValueSearchLimit)
	if err != nil {
		return nil, err
	}
	out := make([]OrgSecretLocation, 0, len(matches))
	if len(matches) == 0 {
		return out, nil
	}
	byProject := map[string][]string{}
	var order []string
	for _, m := range matches {
		if _, ok := byProject[m.ProjectID]; !ok {
			order = append(order, m.ProjectID)
		}
		byProject[m.ProjectID] = append(byProject[m.ProjectID], m.FolderID)
	}
	paths, err := s.mergePaths(ctx, order, byProject)
	if err != nil {
		return nil, err
	}
	for _, m := range matches {
		out = append(out, OrgSecretLocation{Key: m.Key, ProjectID: m.ProjectID, ProjectName: m.ProjectName,
			Environment: Environment{Name: m.EnvironmentName, Slug: m.EnvironmentSlug}, SecretPath: pathOf(paths, m.FolderID)})
	}
	return out, nil
}
