package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/store"
	insightsmodels "github.com/infisical/api/internal/domain/secretsmanager/insights/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const day = 24 * time.Hour

// Reads are the secret, rotation, reminder and project-warning reads the CSVs are built from; the
// insights store answers them.
type Reads interface {
	FindStaleSecrets(ctx context.Context, projectID string, before time.Time, offset, limit int) ([]insightsmodels.StaleSecret, error)
	FolderPaths(ctx context.Context, projectID string, folderIDs []string) (map[string]string, error)
	FindDuplicateGroups(ctx context.Context, projectID string) ([]insightsmodels.DuplicateGroup, error)
	FindRotationsDue(ctx context.Context, projectID string, start, end time.Time) ([]insightsmodels.Rotation, error)
	FindRotations(ctx context.Context, projectID string) ([]insightsmodels.Rotation, error)
	FindRemindersDue(ctx context.Context, projectID string, start, end time.Time) ([]insightsmodels.Reminder, error)
	FindProjectWarnings(ctx context.Context, orgID string, staleBefore time.Time, offset, limit int, onlyWithIssues bool) (insightsmodels.ProjectWarnings, error)
	FindSecretCreationsByWeek(ctx context.Context, orgID string, from, before time.Time) ([]insightsmodels.WeekCount, error)
	CountSecretCreations(ctx context.Context, orgID string, from time.Time) (int, error)
	CountActiveLeases(ctx context.Context, orgID string) (int, error)
	CountProjectUsers(ctx context.Context, orgID string) (int, error)
	CountProjectIdentities(ctx context.Context, orgID string) (int, error)
}

// AuditEvent is one audit log row of the secret access log.
type AuditEvent struct {
	CreatedAt     time.Time
	Actor         string
	ActorMetadata map[string]any
	EventType     string
	EventMetadata map[string]any
	IPAddress     string
}

type AuditEvents interface {
	// ListProjectEvents returns up to limit of the project's events of these types in [start, end),
	// newest first.
	ListProjectEvents(ctx context.Context, orgID, projectID string, eventTypes []string, start, end time.Time, limit int) ([]AuditEvent, error)
}

type Targets interface {
	// Project returns the project's name and org, or found=false.
	Project(ctx context.Context, projectID string) (name, orgID string, found bool, err error)
	Org(ctx context.Context, orgID string) (name string, found bool, err error)
}

type Decrypter interface {
	DecryptProjectValue(ctx context.Context, projectID string, cipherText []byte) ([]byte, error)
}

type ValidationRules interface {
	CountActiveStaticRules(ctx context.Context, projectID string) (int, error)
}

// EmailedReport is one line of the delivery email.
type EmailedReport struct {
	Label     string
	RowCount  int
	Truncated bool
}

// Attachment is one CSV of the delivery email.
type Attachment struct {
	Filename string
	Content  []byte
}

type Mailer interface {
	SendReport(ctx context.Context, recipients []string, targetName, targetType string, reports []EmailedReport, attachments []Attachment) error
}

type GeneratorDeps struct {
	Reports    store.Store
	Reads      Reads
	Events     AuditEvents
	Targets    Targets
	Decrypter  Decrypter
	Rules      ValidationRules
	Mailer     Mailer
	ClickHouse bool
	Now        func() time.Time
}

// Generator is the audit-report-generation queue worker: it builds each requested CSV, emails
// them, and records the outcome on the report.
//
// Spec: backend/src/ee/services/audit-report/audit-report-queue.ts and its generators.
type Generator struct {
	logger *slog.Logger
	deps   *GeneratorDeps
}

func NewGenerator(logger *slog.Logger, deps *GeneratorDeps) *Generator {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Generator{logger: logger, deps: deps}
}

// Generate runs one job. A failure marks the report failed and is returned so the queue retries.
func (g *Generator) Generate(ctx context.Context, reportID string) error {
	report, err := g.deps.Reports.FindByID(ctx, reportID)
	if err != nil {
		return err
	}
	if report == nil {
		g.logger.ErrorContext(ctx, "Audit report generation skipped, report not found", "auditReportId", reportID)
		return nil
	}
	if report.Delivered() {
		return nil
	}
	if report.OrgID != nil {
		err = g.generateOrg(ctx, report)
	} else {
		err = g.generateProject(ctx, report)
	}
	if err != nil {
		g.logger.ErrorContext(ctx, "auditReportQueue: Audit report generation failed", "auditReportId", reportID, "err", err)
		if markErr := g.deps.Reports.MarkFailed(ctx, reportID, failureMessage(err)); markErr != nil {
			return errors.Join(err, markErr)
		}
		return err
	}
	return nil
}

func failureMessage(err error) string {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return err.Error()
}

type generated struct {
	label string
	table models.Table
	typ   models.Type
}

func (g *Generator) generateProject(ctx context.Context, report *models.Report) error {
	projectID := *report.ProjectID
	name, orgID, found, err := g.deps.Targets.Project(ctx, projectID)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("Project '%s' not found", projectID)
	}
	if err := g.deps.Reports.MarkProcessing(ctx, report.ID); err != nil {
		return err
	}
	var out []generated
	for _, c := range report.Configs {
		table, err := g.projectTable(ctx, projectID, orgID, c)
		if err != nil {
			return err
		}
		out = append(out, generated{label: c.Type.Label(), table: table, typ: c.Type})
	}
	if err := g.deliver(ctx, report, name, "project", out); err != nil {
		return err
	}
	g.logger.InfoContext(ctx, "auditReportQueue: Audit report generated", "auditReportId", report.ID, "projectId", projectID)
	return nil
}

func (g *Generator) generateOrg(ctx context.Context, report *models.Report) error {
	orgID := *report.OrgID
	name, found, err := g.deps.Targets.Org(ctx, orgID)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("Organization '%s' not found", orgID)
	}
	if err := g.deps.Reports.MarkProcessing(ctx, report.ID); err != nil {
		return err
	}
	var out []generated
	for _, c := range report.Configs {
		table, err := g.orgTable(ctx, orgID, c.Type)
		if err != nil {
			return err
		}
		out = append(out, generated{label: c.Type.Label(), table: table, typ: c.Type})
	}
	if err := g.deliver(ctx, report, name, "organization", out); err != nil {
		return err
	}
	g.logger.InfoContext(ctx, "auditReportQueue: Org audit report generated", "auditReportId", report.ID, "orgId", orgID)
	return nil
}

func (g *Generator) deliver(ctx context.Context, report *models.Report, targetName, targetType string, reports []generated) error {
	attachments := make([]Attachment, 0, len(reports))
	emailed := make([]EmailedReport, 0, len(reports))
	results := make([]models.ResultEntry, 0, len(reports))
	for _, r := range reports {
		attachments = append(attachments, Attachment{Filename: models.FileName(r.label), Content: r.table.CSV()})
		emailed = append(emailed, EmailedReport{Label: r.label, RowCount: len(r.table.Rows), Truncated: r.table.Truncated})
		results = append(results, models.ResultEntry{Type: r.typ, RowCount: float64(len(r.table.Rows)), Truncated: r.table.Truncated})
	}
	if err := g.deps.Mailer.SendReport(ctx, report.EmailRecipients, targetName, targetType, emailed, attachments); err != nil {
		return err
	}
	return g.deps.Reports.MarkDelivered(ctx, report.ID, models.DeliveredStatus(results), results)
}

func intInput(inputs map[string]any, key string, def int) int {
	switch v := inputs[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	}
	return def
}

func dateInput(inputs map[string]any, key string, def time.Time) time.Time {
	if s, ok := inputs[key].(string); ok {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return t
		}
	}
	return def
}

func jsDate(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

func (g *Generator) paths(ctx context.Context, projectID string, folderIDs []string) (map[string]string, error) {
	seen := map[string]bool{}
	var unique []string
	for _, id := range folderIDs {
		if !seen[id] {
			seen[id] = true
			unique = append(unique, id)
		}
	}
	if len(unique) == 0 {
		return map[string]string{}, nil
	}
	return g.deps.Reads.FolderPaths(ctx, projectID, unique)
}

func pathOf(paths map[string]string, folderID string) string {
	if p, ok := paths[folderID]; ok {
		return p
	}
	return "/"
}

func (g *Generator) projectTable(ctx context.Context, projectID, orgID string, c models.Config) (models.Table, error) {
	now := g.deps.Now()
	switch c.Type {
	case models.TypeStaleSecrets:
		return g.staleSecrets(ctx, projectID, now, intInput(c.Inputs, "staleDays", 90))
	case models.TypeDuplicateSecrets:
		return g.duplicateSecrets(ctx, projectID)
	case models.TypeSecretValidationCompliance:
		return g.validationCompliance(ctx, projectID)
	case models.TypeUpcomingRotations:
		rotations, err := g.deps.Reads.FindRotationsDue(ctx, projectID, now, now.Add(time.Duration(intInput(c.Inputs, "daysAhead", 7))*day))
		if err != nil {
			return models.Table{}, err
		}
		return g.rotationTable(ctx, projectID, rotations)
	case models.TypeFailedRotations:
		all, err := g.deps.Reads.FindRotations(ctx, projectID)
		if err != nil {
			return models.Table{}, err
		}
		var failed []insightsmodels.Rotation
		for _, r := range all {
			if r.RotationStatus == insightsmodels.RotationStatusFailed {
				failed = append(failed, r)
			}
		}
		return g.rotationTable(ctx, projectID, failed)
	case models.TypeUpcomingReminders:
		return g.upcomingReminders(ctx, projectID, now, intInput(c.Inputs, "daysAhead", 7))
	case models.TypeSecretAccessLog:
		to := dateInput(c.Inputs, "toDate", now)
		return g.secretAccessLog(ctx, projectID, orgID, dateInput(c.Inputs, "fromDate", to.Add(-30*day)), to)
	}
	return models.Table{}, fmt.Errorf("unknown report type %q", c.Type)
}

func (g *Generator) staleSecrets(ctx context.Context, projectID string, now time.Time, staleDays int) (models.Table, error) {
	secrets, err := g.deps.Reads.FindStaleSecrets(ctx, projectID, now.Add(-time.Duration(staleDays)*day), 0, models.MaxRows+1)
	if err != nil {
		return models.Table{}, err
	}
	keep, truncated := models.CapRows(len(secrets))
	secrets = secrets[:keep]
	ids := make([]string, 0, len(secrets))
	for _, s := range secrets {
		ids = append(ids, s.FolderID)
	}
	paths, err := g.paths(ctx, projectID, ids)
	if err != nil {
		return models.Table{}, err
	}
	table := models.Table{Columns: []string{"secretKey", "environment", "secretPath", "lastUpdatedAt", "daysSinceUpdate"}, Truncated: truncated}
	for _, s := range secrets {
		table.Rows = append(table.Rows, map[string]any{"secretKey": s.Key, "environment": s.EnvironmentSlug,
			"secretPath": pathOf(paths, s.FolderID), "lastUpdatedAt": jsDate(s.UpdatedAt),
			"daysSinceUpdate": max(0, int(now.Sub(s.UpdatedAt)/day))})
	}
	return table, nil
}

// secretReference matches a ${...} reference, as the TypeScript INTERPOLATION_TEST_REGEX does.
var secretReference = regexp.MustCompile(`\$\{([a-zA-Z0-9\-_.@]+(?: +[a-zA-Z0-9\-_@]+)*)\}`)

func (g *Generator) duplicateSecrets(ctx context.Context, projectID string) (models.Table, error) {
	table := models.Table{Columns: []string{"groupId", "secretKey", "environment", "secretPath"}}
	groups, err := g.deps.Reads.FindDuplicateGroups(ctx, projectID)
	if err != nil || len(groups) == 0 {
		return table, err
	}
	var real []insightsmodels.DuplicateGroup
	var ids []string
	for _, group := range groups {
		if len(group.Secrets) == 0 {
			continue
		}
		if enc := group.Secrets[0].EncryptedValue; len(enc) > 0 {
			plain, err := g.deps.Decrypter.DecryptProjectValue(ctx, projectID, enc)
			if err != nil {
				return models.Table{}, err
			}
			if secretReference.Match(plain) {
				continue
			}
		}
		real = append(real, group)
		for _, s := range group.Secrets {
			ids = append(ids, s.FolderID)
		}
	}
	paths, err := g.paths(ctx, projectID, ids)
	if err != nil {
		return models.Table{}, err
	}
	for i, group := range real {
		for _, s := range group.Secrets {
			if len(table.Rows) >= models.MaxRows {
				table.Truncated = true
				break
			}
			table.Rows = append(table.Rows, map[string]any{"groupId": i + 1, "secretKey": s.Key,
				"environment": s.EnvironmentSlug, "secretPath": pathOf(paths, s.FolderID)})
		}
	}
	return table, nil
}

// TODO(port): secret-validation-rules - evaluating a project's static secret rules needs the rule
// engine; until it is ported a project with active rules fails this report instead of guessing.
func (g *Generator) validationCompliance(ctx context.Context, projectID string) (models.Table, error) {
	table := models.Table{Columns: []string{"secretKey", "environment", "secretPath", "ruleName", "constraintType", "violation"}}
	n, err := g.deps.Rules.CountActiveStaticRules(ctx, projectID)
	if err != nil || n == 0 {
		return table, err
	}
	return models.Table{}, errutil.NotImplemented("The 'Secret Validation Compliance Violations' report is not yet supported by this server")
}

func (g *Generator) rotationTable(ctx context.Context, projectID string, rotations []insightsmodels.Rotation) (models.Table, error) {
	keep, truncated := models.CapRows(len(rotations))
	rotations = rotations[:keep]
	ids := make([]string, 0, len(rotations))
	for _, r := range rotations {
		ids = append(ids, r.FolderID)
	}
	paths, err := g.paths(ctx, projectID, ids)
	if err != nil {
		return models.Table{}, err
	}
	table := models.Table{Columns: []string{"rotationName", "secretKeys", "environment", "secretPath", "nextRotationAt",
		"rotationStatus", "rotationInterval"}, Truncated: truncated}
	for _, r := range rotations {
		var next any
		if r.NextRotationAt != nil {
			next = jsDate(*r.NextRotationAt)
		}
		table.Rows = append(table.Rows, map[string]any{"rotationName": r.Name, "secretKeys": strings.Join(r.SecretKeys, ";"),
			"environment": r.EnvironmentSlug, "secretPath": pathOf(paths, r.FolderID), "nextRotationAt": next,
			"rotationStatus": r.RotationStatus, "rotationInterval": r.RotationInterval})
	}
	return table, nil
}

func (g *Generator) upcomingReminders(ctx context.Context, projectID string, now time.Time, daysAhead int) (models.Table, error) {
	found, err := g.deps.Reads.FindRemindersDue(ctx, projectID, now, now.Add(time.Duration(daysAhead)*day))
	if err != nil {
		return models.Table{}, err
	}
	var reminders []insightsmodels.Reminder
	for _, r := range found {
		if !r.NextReminderDate.Before(now) {
			reminders = append(reminders, r)
		}
	}
	keep, truncated := models.CapRows(len(reminders))
	reminders = reminders[:keep]
	ids := make([]string, 0, len(reminders))
	for _, r := range reminders {
		ids = append(ids, r.FolderID)
	}
	paths, err := g.paths(ctx, projectID, ids)
	if err != nil {
		return models.Table{}, err
	}
	table := models.Table{Columns: []string{"secretKey", "environment", "secretPath", "nextReminderDate", "message"}, Truncated: truncated}
	for _, r := range reminders {
		var message any
		if r.Message != nil {
			message = *r.Message
		}
		table.Rows = append(table.Rows, map[string]any{"secretKey": r.SecretKey, "environment": r.EnvironmentSlug,
			"secretPath": pathOf(paths, r.FolderID), "nextReminderDate": jsDate(r.NextReminderDate), "message": message})
	}
	return table, nil
}

var secretAccessEventTypes = []string{"get-secrets", "get-secret", "dashboard-get-secret-value", "create-secret",
	"create-secrets", "update-secret", "update-secrets", "delete-secret", "delete-secrets"}

func metaString(meta map[string]any, key string) (string, bool) {
	s, ok := meta[key].(string)
	return s, ok
}

func firstPresent(meta map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := metaString(meta, k); ok {
			return s
		}
	}
	return ""
}

func (g *Generator) secretAccessLog(ctx context.Context, projectID, orgID string, from, to time.Time) (models.Table, error) {
	logs, err := g.deps.Events.ListProjectEvents(ctx, orgID, projectID, secretAccessEventTypes, from, to, models.MaxRows+1)
	if err != nil {
		return models.Table{}, err
	}
	keep, truncated := models.CapRows(len(logs))
	table := models.Table{Columns: []string{"timestamp", "actorType", "actorName", "actorEmail", "eventType", "secretKey",
		"environment", "secretPath", "ipAddress"}, Truncated: truncated}
	for _, l := range logs[:keep] {
		table.Rows = append(table.Rows, map[string]any{
			"timestamp": jsDate(l.CreatedAt), "actorType": l.Actor,
			"actorName":  firstPresent(l.ActorMetadata, "name", "username", "email", "identityId"),
			"actorEmail": firstPresent(l.ActorMetadata, "email"), "eventType": l.EventType,
			"secretKey": firstPresent(l.EventMetadata, "secretKey"), "environment": firstPresent(l.EventMetadata, "environment"),
			"secretPath": firstPresent(l.EventMetadata, "secretPath"), "ipAddress": l.IPAddress,
		})
	}
	return table, nil
}

func (g *Generator) orgTable(ctx context.Context, orgID string, t models.Type) (models.Table, error) {
	switch t {
	case models.TypeOrgUsageSummary:
		leases, err := g.deps.Reads.CountActiveLeases(ctx, orgID)
		if err != nil {
			return models.Table{}, err
		}
		users, err := g.deps.Reads.CountProjectUsers(ctx, orgID)
		if err != nil {
			return models.Table{}, err
		}
		identities, err := g.deps.Reads.CountProjectIdentities(ctx, orgID)
		if err != nil {
			return models.Table{}, err
		}
		return models.Table{Columns: []string{"activeLeases", "users", "machineIdentities"},
			Rows: []map[string]any{{"activeLeases": leases, "users": users, "machineIdentities": identities}}}, nil
	case models.TypeOrgNeedsAttention:
		return g.needsAttention(ctx, orgID)
	case models.TypeOrgStaticSecretUsage:
		return g.staticSecretUsage(ctx, orgID)
	case models.TypeOrgAuthMethods, models.TypeOrgSecretAccessVolume:
		if !g.deps.ClickHouse {
			return models.Table{}, fmt.Errorf("The '%s' report requires audit logs to be stored in ClickHouse, which is not enabled on this instance", t.Label())
		}
		// TODO(port): audit-log-storage - org-wide counts over ClickHouse.
		return models.Table{}, errutil.NotImplemented("The '%s' report is not yet supported by this server", t.Label())
	}
	return models.Table{}, fmt.Errorf("unknown report type %q", t)
}

func (g *Generator) needsAttention(ctx context.Context, orgID string) (models.Table, error) {
	staleBefore := g.deps.Now().AddDate(0, 0, -insightsStaleDays)
	found, err := g.deps.Reads.FindProjectWarnings(ctx, orgID, staleBefore, 0, models.MaxRows+1, true)
	if err != nil {
		return models.Table{}, err
	}
	keep, truncated := models.CapRows(len(found.Projects))
	table := models.Table{Columns: []string{"projectName", "projectSlug", "duplicatedSecrets", "staleSecrets", "failedRotations",
		"failedSyncs", "orphanedLeases", "severityScore"}, Truncated: truncated}
	for _, p := range found.Projects[:keep] {
		table.Rows = append(table.Rows, map[string]any{"projectName": p.ProjectName, "projectSlug": p.ProjectSlug,
			"duplicatedSecrets": p.DuplicatedSecrets, "staleSecrets": p.StaleSecrets, "failedRotations": p.FailedRotations,
			"failedSyncs": p.FailedSyncs, "orphanedLeases": p.OrphanedLeases, "severityScore": p.SeverityScore})
	}
	return table, nil
}

// insightsStaleDays is the stale threshold the insights dashboards use.
const insightsStaleDays = 90

const staticSecretUsageWeeks = 12

func (g *Generator) staticSecretUsage(ctx context.Context, orgID string) (models.Table, error) {
	now := g.deps.Now().UTC()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	currentWeek := today.AddDate(0, 0, -((int(today.Weekday()) + 6) % 7))
	windowStart := currentWeek.AddDate(0, 0, -(staticSecretUsageWeeks-1)*7)
	prior, err := g.deps.Reads.FindSecretCreationsByWeek(ctx, orgID, windowStart, currentWeek)
	if err != nil {
		return models.Table{}, err
	}
	thisWeek, err := g.deps.Reads.CountSecretCreations(ctx, orgID, currentWeek)
	if err != nil {
		return models.Table{}, err
	}
	byWeek := map[string]int{}
	for _, w := range prior {
		byWeek[w.WeekStart] = w.Count
	}
	current := currentWeek.Format(time.DateOnly)
	byWeek[current] = thisWeek
	weeks := make([]string, 0, staticSecretUsageWeeks)
	for i := staticSecretUsageWeeks - 1; i >= 0; i-- {
		weeks = append(weeks, currentWeek.AddDate(0, 0, -7*i).Format(time.DateOnly))
	}
	sort.Strings(weeks)
	table := models.Table{Columns: []string{"weekStart", "totalSecrets", "isPartial"}}
	for _, w := range weeks {
		table.Rows = append(table.Rows, map[string]any{"weekStart": w, "totalSecrets": byWeek[w], "isPartial": fmt.Sprint(w == current)})
	}
	return table, nil
}
