package service

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/models"
	"github.com/infisical/api/internal/domain/secretsmanager/insights/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cache"
	"github.com/infisical/api/internal/platform/errutil"
)

// Calendar lists the rotations and reminders due in a month, padded by a day on each side so a
// calendar in any time zone shows the edges of the month.
func (s *Service) Calendar(ctx context.Context, actor *auth.Identity, projectID string, month, year int) (*Calendar, error) {
	if _, err := s.checkProject(ctx, actor, projectID); err != nil {
		return nil, err
	}
	out, err := cache.Get(ctx, s.deps.Cache, cache.Entry[Calendar]{
		Key: cacheKey(projectID, fmt.Sprintf("calendar:%d-%d", year, month)),
		TTL: projectCacheTTL,
		Load: func(ctx context.Context) (Calendar, error) {
			if err := s.assertSecretV2Bridge(ctx, projectID); err != nil {
				return Calendar{}, err
			}
			start := time.Date(year, time.Month(month), 0, 0, 0, 0, 0, time.UTC)
			end := time.Date(year, time.Month(month)+1, 1, 23, 59, 59, int(999*time.Millisecond), time.UTC)
			rotations, err := s.deps.Store.FindRotationsDue(ctx, projectID, start, end)
			if err != nil {
				return Calendar{}, err
			}
			reminders, err := s.reminders(ctx, projectID, start, end)
			if err != nil {
				return Calendar{}, err
			}
			paths, err := s.rotationPaths(ctx, projectID, rotations)
			if err != nil {
				return Calendar{}, err
			}
			out := Calendar{Rotations: make([]CalendarRotation, 0, len(rotations)), Reminders: reminders}
			for _, r := range rotations {
				status := r.RotationStatus
				out.Rotations = append(out.Rotations, CalendarRotation{
					ID: r.ID, Name: r.Name, Type: r.Type, NextRotationAt: r.NextRotationAt, Environment: r.EnvironmentSlug,
					SecretPath: pathOf(paths, r.FolderID), SecretKeys: nonNil(r.SecretKeys), RotationInterval: r.RotationInterval,
					RotationStatus: &status, IsAutoRotationEnabled: r.IsAutoRotationEnabled,
				})
			}
			return out, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func nonNil(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

func (s *Service) rotationPaths(ctx context.Context, projectID string, rotations []models.Rotation) (map[string]string, error) {
	ids := make([]string, 0, len(rotations))
	for _, r := range rotations {
		ids = append(ids, r.FolderID)
	}
	return s.folderPaths(ctx, projectID, ids)
}

func (s *Service) reminders(ctx context.Context, projectID string, start, end time.Time) ([]CalendarReminder, error) {
	reminders, err := s.deps.Store.FindRemindersDue(ctx, projectID, start, end)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(reminders))
	for _, r := range reminders {
		ids = append(ids, r.FolderID)
	}
	paths, err := s.folderPaths(ctx, projectID, ids)
	if err != nil {
		return nil, err
	}
	out := make([]CalendarReminder, 0, len(reminders))
	for _, r := range reminders {
		out = append(out, CalendarReminder{
			ID: r.ID, SecretID: r.SecretID, SecretKey: r.SecretKey, NextReminderDate: r.NextReminderDate, Message: r.Message,
			Environment: r.EnvironmentSlug, SecretPath: pathOf(paths, r.FolderID), RepeatDays: r.RepeatDays,
		})
	}
	return out, nil
}

// projectEvents counts a project's secret value reads in the Postgres audit log.
func (s *Service) projectEvents(actor *auth.Identity, projectID string, start, end time.Time) (store.EventQuery, error) {
	if s.deps.AuditLogsInClickHouse {
		// TODO(port): audit-log-storage - auditLogAnalyticsService over ClickHouse.
		return store.EventQuery{}, errutil.NotImplemented(clickHouseAnalyticsNotPorted)
	}
	return store.EventQuery{OrgID: actor.OrgID.String(), ProjectID: projectID, EventTypes: valueEventTypes, Start: start, End: end}, nil
}

// AccessVolume counts secret value reads per UTC day and actor over the last week.
func (s *Service) AccessVolume(ctx context.Context, actor *auth.Identity, projectID string) (*AccessVolume, error) {
	if _, err := s.checkProject(ctx, actor, projectID); err != nil {
		return nil, err
	}
	out, err := cache.Get(ctx, s.deps.Cache, cache.Entry[AccessVolume]{
		Key: cacheKey(projectID, "access-volume"),
		TTL: projectCacheTTL,
		Load: func(ctx context.Context) (AccessVolume, error) {
			dates, start, end := accessVolumeWindow(s.deps.Now())
			q, err := s.projectEvents(actor, projectID, start, end)
			if err != nil {
				return AccessVolume{}, err
			}
			rows, err := s.deps.Store.CountProjectEventsByDateAndActor(ctx, q)
			if err != nil {
				return AccessVolume{}, err
			}
			names, err := s.userDisplayNames(ctx, rows)
			if err != nil {
				return AccessVolume{}, err
			}
			return collapseAccessVolume(dates, rows, names), nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func metaString(meta map[string]any, key string) string {
	v, _ := meta[key].(string)
	return v
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func (s *Service) userDisplayNames(ctx context.Context, rows []models.EventCount) (map[string]string, error) {
	var ids []string
	for _, r := range rows {
		if id := metaString(r.ActorMetadata, "userId"); r.Actor == "user" && id != "" {
			ids = append(ids, id)
		}
	}
	names := map[string]string{}
	if len(ids) == 0 {
		return names, nil
	}
	users, err := s.deps.Store.FindUsers(ctx, unique(ids))
	if err != nil {
		return nil, err
	}
	for _, u := range users {
		var parts []string
		for _, p := range []*string{u.FirstName, u.LastName} {
			if p != nil && *p != "" {
				parts = append(parts, *p)
			}
		}
		if name := strings.Join(parts, " "); name != "" {
			names[u.ID] = name
		}
	}
	return names, nil
}

func actorName(row models.EventCount, userNames map[string]string) string {
	meta := row.ActorMetadata
	if row.Actor == "user" {
		userID := metaString(meta, "userId")
		return firstNonEmpty(userNames[userID], metaString(meta, "email"), metaString(meta, "username"), "Unknown")
	}
	return firstNonEmpty(metaString(meta, "name"), metaString(meta, "identityId"), "Unknown")
}

func collapseAccessVolume(dates []string, rows []models.EventCount, userNames map[string]string) AccessVolume {
	type dayActors struct {
		order  []string
		actors map[string]*AccessVolumeActor
	}
	days := make(map[string]*dayActors, len(dates))
	for _, d := range dates {
		days[d] = &dayActors{actors: map[string]*AccessVolumeActor{}}
	}
	for _, row := range rows {
		day, ok := days[row.Date]
		if !ok {
			continue
		}
		name := actorName(row, userNames)
		key := row.Actor + ":" + name
		if existing, ok := day.actors[key]; ok {
			existing.Count += row.Count
			continue
		}
		day.order = append(day.order, key)
		day.actors[key] = &AccessVolumeActor{Name: name, Type: row.Actor, Count: row.Count}
	}
	out := AccessVolume{Days: make([]AccessVolumeDay, 0, len(dates))}
	for _, d := range dates {
		day := days[d]
		actors := make([]AccessVolumeActor, 0, len(day.order))
		total := 0
		for _, key := range day.order {
			actors = append(actors, *day.actors[key])
			total += day.actors[key].Count
		}
		sort.SliceStable(actors, func(i, j int) bool { return actors[i].Count > actors[j].Count })
		out.Days = append(out.Days, AccessVolumeDay{Date: d, Total: total, Actors: actors})
	}
	return out
}

var userAuthMethodLabels = map[string]string{
	"email": "Email", "google": "Google", "github": "GitHub", "gitlab": "GitLab", "okta-saml": "Okta SAML",
	"azure-saml": "Azure SAML", "jumpcloud-saml": "JumpCloud SAML", "google-saml": "Google SAML",
	"keycloak-saml": "Keycloak SAML", "auth0-saml": "Auth0 SAML", "ldap": "LDAP", "oidc": "OIDC",
}

var identityAuthMethodLabels = map[string]string{
	"universal-auth": "Universal Auth", "token-auth": "Token Auth", "kubernetes-auth": "Kubernetes",
	"gcp-auth": "GCP Auth", "aws-auth": "AWS Auth", "azure-auth": "Azure Auth", "oidc-auth": "OIDC",
	"jwt-auth": "JWT Auth", "ldap-auth": "LDAP Auth", "alicloud-auth": "AliCloud Auth",
	"tls-cert-auth": "TLS Certificate", "oci-auth": "OCI Auth", "spiffe-auth": "SPIFFE Auth",
}

func authMethodLabel(row models.EventCount) string {
	raw := metaString(row.ActorMetadata, "authMethod")
	switch row.Actor {
	case "user":
		raw = firstNonEmpty(raw, "Unknown")
		return firstNonEmpty(userAuthMethodLabels[raw], raw)
	case "identity":
		if raw == "" {
			return "Unknown"
		}
		return firstNonEmpty(identityAuthMethodLabels[raw], raw)
	case "service":
		return "Service Token"
	default:
		return row.Actor
	}
}

// AuthMethodDistribution counts secret value reads per login method over the last days days.
func (s *Service) AuthMethodDistribution(ctx context.Context, actor *auth.Identity, projectID string, days int) (*AuthMethods, error) {
	if _, err := s.checkProject(ctx, actor, projectID); err != nil {
		return nil, err
	}
	out, err := cache.Get(ctx, s.deps.Cache, cache.Entry[AuthMethods]{
		Key: cacheKey(projectID, fmt.Sprintf("auth-methods:%d", days)),
		TTL: projectCacheTTL,
		Load: func(ctx context.Context) (AuthMethods, error) {
			end := s.deps.Now().UTC()
			q, err := s.projectEvents(actor, projectID, end.AddDate(0, 0, -days), end)
			if err != nil {
				return AuthMethods{}, err
			}
			rows, err := s.deps.Store.CountProjectEventsByActor(ctx, q)
			if err != nil {
				return AuthMethods{}, err
			}
			var order []string
			counts := map[string]int{}
			for _, row := range rows {
				method := authMethodLabel(row)
				if _, seen := counts[method]; !seen {
					order = append(order, method)
				}
				counts[method] += row.Count
			}
			out := AuthMethods{Methods: make([]MethodCount, 0, len(order))}
			for _, m := range order {
				out.Methods = append(out.Methods, MethodCount{Method: m, Count: counts[m]})
			}
			sort.SliceStable(out.Methods, func(i, j int) bool { return out.Methods[i].Count > out.Methods[j].Count })
			return out, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// Summary lists what needs attention: rotations due within a week or failed, reminders due within a
// week or overdue, and a page of secrets unchanged for 90 days.
func (s *Service) Summary(ctx context.Context, actor *auth.Identity, projectID string, staleOffset, staleLimit int) (*Summary, error) {
	if _, err := s.checkProject(ctx, actor, projectID); err != nil {
		return nil, err
	}
	out, err := cache.Get(ctx, s.deps.Cache, cache.Entry[Summary]{
		Key: cacheKey(projectID, fmt.Sprintf("summary:%d:%d", staleOffset, staleLimit)),
		TTL: projectCacheTTL,
		Load: func(ctx context.Context) (Summary, error) {
			return s.loadSummary(ctx, projectID, staleOffset, staleLimit)
		},
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *Service) loadSummary(ctx context.Context, projectID string, staleOffset, staleLimit int) (Summary, error) {
	if err := s.assertSecretV2Bridge(ctx, projectID); err != nil {
		return Summary{}, err
	}
	now := s.deps.Now()
	in7Days := now.AddDate(0, 0, 7)
	staleBefore := now.AddDate(0, 0, -staleSecretThresholdDays)

	upcoming, err := s.deps.Store.FindRotationsDue(ctx, projectID, staleBefore, in7Days)
	if err != nil {
		return Summary{}, err
	}
	all, err := s.deps.Store.FindRotations(ctx, projectID)
	if err != nil {
		return Summary{}, err
	}
	reminders, err := s.reminders(ctx, projectID, staleBefore, in7Days)
	if err != nil {
		return Summary{}, err
	}
	paths, err := s.rotationPaths(ctx, projectID, append(append([]models.Rotation{}, upcoming...), all...))
	if err != nil {
		return Summary{}, err
	}
	toSummary := func(r models.Rotation) SummaryRotation {
		status := r.RotationStatus
		return SummaryRotation{Name: r.Name, Environment: r.EnvironmentSlug, SecretPath: pathOf(paths, r.FolderID),
			NextRotationAt: r.NextRotationAt, RotationStatus: &status}
	}
	out := Summary{
		UpcomingRotations: make([]SummaryRotation, 0, len(upcoming)), FailedRotations: []SummaryRotation{},
		UpcomingReminders: []SummaryReminder{}, OverdueReminders: []SummaryReminder{}, StaleSecrets: []StaleSecret{},
	}
	for _, r := range upcoming {
		out.UpcomingRotations = append(out.UpcomingRotations, toSummary(r))
	}
	for _, r := range all {
		if r.RotationStatus == models.RotationStatusFailed {
			out.FailedRotations = append(out.FailedRotations, toSummary(r))
		}
	}
	for _, r := range reminders {
		entry := SummaryReminder{SecretKey: r.SecretKey, Environment: r.Environment, SecretPath: r.SecretPath, NextReminderDate: r.NextReminderDate}
		if r.NextReminderDate.Before(now) {
			out.OverdueReminders = append(out.OverdueReminders, entry)
		} else {
			out.UpcomingReminders = append(out.UpcomingReminders, entry)
		}
	}

	stale, err := s.deps.Store.FindStaleSecrets(ctx, projectID, staleBefore, staleOffset, staleLimit)
	if err != nil {
		return Summary{}, err
	}
	if out.TotalStaleCount, err = s.deps.Store.CountStaleSecrets(ctx, projectID, staleBefore); err != nil {
		return Summary{}, err
	}
	ids := make([]string, 0, len(stale))
	for _, st := range stale {
		ids = append(ids, st.FolderID)
	}
	stalePaths, err := s.folderPaths(ctx, projectID, ids)
	if err != nil {
		return Summary{}, err
	}
	for _, st := range stale {
		out.StaleSecrets = append(out.StaleSecrets, StaleSecret{Key: st.Key, Environment: st.EnvironmentSlug,
			SecretPath: pathOf(stalePaths, st.FolderID), UpdatedAt: st.UpdatedAt})
	}
	return out, nil
}

// decryptsToReference reports whether a duplicated value is a ${...} reference, which is meant to
// repeat and is not reported.
func decryptsToReference(cipher Cipher, encrypted []byte) (bool, error) {
	if len(encrypted) == 0 {
		return false, nil
	}
	plain, err := cipher.Decrypt(encrypted)
	if err != nil {
		return false, err
	}
	return secretReference.Match(plain), nil
}

// SecretsDuplication groups the project's shared secrets by value, using the project blind index.
// The second result is the seconds the cached answer has left, or -1.
func (s *Service) SecretsDuplication(ctx context.Context, actor *auth.Identity, projectID string) (*ProjectDuplication, int64, error) {
	if _, err := s.checkProject(ctx, actor, projectID); err != nil {
		return nil, -1, err
	}
	key := cacheKey(projectID, "secrets-duplication")
	project, err := s.deps.Store.FindProject(ctx, projectID)
	if err != nil {
		return nil, -1, err
	}
	if project == nil {
		return nil, -1, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if !project.SecretBlindIndexEnabled {
		return &ProjectDuplication{SecretBlindIndexEnabled: false, Groups: []ProjectDuplicateGroup{}}, -1, nil
	}
	out, err := cache.Get(ctx, s.deps.Cache, cache.Entry[ProjectDuplication]{
		Key: key,
		TTL: duplicationCacheTTL,
		Load: func(ctx context.Context) (ProjectDuplication, error) {
			return s.loadProjectDuplication(ctx, projectID)
		},
	})
	if err != nil {
		return nil, -1, err
	}
	return &out, s.remainingTTL(ctx, key), nil
}

func (s *Service) loadProjectDuplication(ctx context.Context, projectID string) (ProjectDuplication, error) {
	groups, err := s.deps.Store.FindDuplicateGroups(ctx, projectID)
	if err != nil {
		return ProjectDuplication{}, err
	}
	cipher, err := s.deps.Keys.ProjectCipher(ctx, projectID)
	if err != nil {
		return ProjectDuplication{}, err
	}
	var kept []models.DuplicateGroup
	var folderIDs []string
	for _, g := range groups {
		if len(g.Secrets) == 0 {
			continue
		}
		isReference, err := decryptsToReference(cipher, g.Secrets[0].EncryptedValue)
		if err != nil {
			return ProjectDuplication{}, err
		}
		if isReference {
			continue
		}
		kept = append(kept, g)
		for _, sec := range g.Secrets {
			folderIDs = append(folderIDs, sec.FolderID)
		}
	}
	paths, err := s.folderPaths(ctx, projectID, folderIDs)
	if err != nil {
		return ProjectDuplication{}, err
	}
	out := ProjectDuplication{SecretBlindIndexEnabled: true, Groups: make([]ProjectDuplicateGroup, 0, len(kept))}
	for _, g := range kept {
		group := ProjectDuplicateGroup{Secrets: make([]ProjectSecretLocation, 0, len(g.Secrets))}
		for _, sec := range g.Secrets {
			group.Secrets = append(group.Secrets, ProjectSecretLocation{Key: sec.Key,
				Environment: Environment{Name: sec.EnvironmentName, Slug: sec.EnvironmentSlug}, SecretPath: pathOf(paths, sec.FolderID)})
		}
		out.Groups = append(out.Groups, group)
	}
	return out, nil
}

// Counts returns the project's resource counts. The honey token count is hidden unless both the
// plan and the caller's permission allow it.
func (s *Service) Counts(ctx context.Context, actor *auth.Identity, projectID string) (*Counts, error) {
	access, err := s.checkProject(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	out, err := cache.Get(ctx, s.deps.Cache, cache.Entry[Counts]{
		Key: cacheKey(projectID, "counts"),
		TTL: projectCacheTTL,
		Load: func(ctx context.Context) (Counts, error) {
			return s.loadCounts(ctx, actor, projectID)
		},
	})
	if err != nil {
		return nil, err
	}
	if !access.Can(ActionRead, SubjectHoneyTokens) {
		out.HoneyTokenCount = nil
	}
	return &out, nil
}

func (s *Service) loadCounts(ctx context.Context, actor *auth.Identity, projectID string) (Counts, error) {
	if err := s.assertSecretV2Bridge(ctx, projectID); err != nil {
		return Counts{}, err
	}
	var out Counts
	var err error
	st := s.deps.Store
	if out.SecretCount, err = st.CountSecrets(ctx, projectID); err != nil {
		return Counts{}, err
	}
	if out.FolderCount, err = st.CountFolders(ctx, projectID); err != nil {
		return Counts{}, err
	}
	if out.DynamicSecretCount, err = st.CountDynamicSecrets(ctx, projectID); err != nil {
		return Counts{}, err
	}
	if out.SecretRotationCount, err = st.CountRotations(ctx, projectID); err != nil {
		return Counts{}, err
	}
	if s.deps.Plans.HasHoneyTokens(ctx, actor.OrgID) {
		n, err := st.CountHoneyTokens(ctx, projectID)
		if err != nil {
			return Counts{}, err
		}
		out.HoneyTokenCount = &n
	}
	return out, nil
}
