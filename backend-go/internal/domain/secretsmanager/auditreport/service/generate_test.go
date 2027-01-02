package service_test

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/service"
	auditreporttest "github.com/infisical/api/internal/domain/secretsmanager/auditreport/testing"
	insightsmodels "github.com/infisical/api/internal/domain/secretsmanager/insights/models"
	insightstest "github.com/infisical/api/internal/domain/secretsmanager/insights/testing"
)

type sentReport struct {
	recipients  []string
	targetName  string
	targetType  string
	reports     []service.EmailedReport
	attachments []service.Attachment
}

type fakeMailer struct {
	sent []sentReport
	err  error
}

func (m *fakeMailer) SendReport(_ context.Context, recipients []string, targetName, targetType string, reports []service.EmailedReport, attachments []service.Attachment) error {
	if m.err != nil {
		return m.err
	}
	m.sent = append(m.sent, sentReport{recipients, targetName, targetType, reports, attachments})
	return nil
}

type fakeTargets struct{ projects, orgs map[string]string }

func (t fakeTargets) Project(_ context.Context, id string) (string, string, bool, error) {
	name, ok := t.projects[id]
	return name, "org-1", ok, nil
}

func (t fakeTargets) Org(_ context.Context, id string) (string, bool, error) {
	name, ok := t.orgs[id]
	return name, ok, nil
}

type prefixDecrypter struct{}

func (prefixDecrypter) DecryptProjectValue(_ context.Context, _ string, b []byte) ([]byte, error) {
	return b[len("enc:"):], nil
}

type fakeRules struct{ n int }

func (r fakeRules) CountActiveStaticRules(context.Context, string) (int, error) { return r.n, nil }

type fakeEvents struct{ events []service.AuditEvent }

func (e fakeEvents) ListProjectEvents(context.Context, string, string, []string, time.Time, time.Time, int) ([]service.AuditEvent, error) {
	return e.events, nil
}

type generatorFixture struct {
	gen     *service.Generator
	reports *auditreporttest.FakeStore
	reads   *insightstest.FakeStore
	mailer  *fakeMailer
	deps    *service.GeneratorDeps
	sc      insightstest.Scope
	now     time.Time
}

func newGenerator(t *testing.T) *generatorFixture {
	t.Helper()
	reads := insightstest.NewFakeStore()
	sc := reads.NewProject(t, "", true)
	f := &generatorFixture{reports: auditreporttest.NewFakeStore(), reads: reads, mailer: &fakeMailer{}, sc: sc,
		now: time.Date(2026, 3, 11, 12, 0, 0, 0, time.UTC)}
	f.deps = &service.GeneratorDeps{
		Reports: f.reports, Reads: reads, Events: fakeEvents{}, Decrypter: prefixDecrypter{}, Rules: fakeRules{},
		Targets: fakeTargets{projects: map[string]string{sc.ProjectID: "Payments"}, orgs: map[string]string{sc.OrgID: "Acme"}},
		Mailer:  f.mailer, Now: func() time.Time { return f.now },
	}
	f.gen = service.NewGenerator(slog.New(slog.DiscardHandler), f.deps)
	return f
}

func (f *generatorFixture) projectReport(configs ...models.Config) *models.Report {
	return f.reports.Seed(models.NewProjectReport(f.sc.ProjectID, "user-1", configs, []string{"a@example.com"}))
}

func TestGenerate_ProjectReportIsEmailedAndCompleted(t *testing.T) {
	f := newGenerator(t)
	folder := f.reads.AddFolder(t, f.sc, f.sc.RootFolderID, "db")
	f.reads.AddSecret(t, f.sc, insightstest.Secret{FolderID: folder, Key: "OLD", UpdatedAt: f.now.AddDate(0, 0, -100)})
	f.reads.AddSecret(t, f.sc, insightstest.Secret{FolderID: folder, Key: "A", BlindIndex: "x", EncryptedValue: []byte("enc:v")})
	f.reads.AddSecret(t, f.sc, insightstest.Secret{FolderID: folder, Key: "B", BlindIndex: "x", EncryptedValue: []byte("enc:v")})
	f.reads.AddSecret(t, f.sc, insightstest.Secret{FolderID: folder, Key: "R1", BlindIndex: "y", EncryptedValue: []byte("enc:${dev.X}")})
	f.reads.AddSecret(t, f.sc, insightstest.Secret{FolderID: folder, Key: "R2", BlindIndex: "y", EncryptedValue: []byte("enc:${dev.X}")})
	report := f.projectReport(
		models.Config{Type: models.TypeStaleSecrets, Inputs: map[string]any{"staleDays": float64(90)}},
		models.Config{Type: models.TypeDuplicateSecrets, Inputs: map[string]any{}},
	)

	if err := f.gen.Generate(t.Context(), report.ID); err != nil {
		t.Fatal(err)
	}
	if len(f.mailer.sent) != 1 {
		t.Fatalf("sent %d emails, want 1", len(f.mailer.sent))
	}
	sent := f.mailer.sent[0]
	if sent.targetName != "Payments" || sent.targetType != "project" || sent.recipients[0] != "a@example.com" ||
		len(sent.attachments) != 2 || sent.attachments[0].Filename != "stale-secrets.csv" || sent.attachments[1].Filename != "duplicate-secrets.csv" {
		t.Fatalf("email = %+v", sent)
	}
	stale := string(sent.attachments[0].Content)
	if !strings.HasPrefix(stale, "Secret Key,Environment,Secret Path,Last Updated At,Days Since Update\r\nOLD,dev,/db,2025-12-01T12:00:00.000Z,100") {
		t.Fatalf("stale CSV = %q", stale)
	}
	if dup := string(sent.attachments[1].Content); strings.Count(dup, "\r\n") != 2 || strings.Contains(dup, "R1") {
		t.Fatalf("duplicate CSV = %q, want one group without the references", dup)
	}
	got, _ := f.reports.FindByID(t.Context(), report.ID)
	if got.Status != models.StatusCompleted || len(got.ResultSummary) != 2 || got.ResultSummary[0].RowCount != 1 || got.ResultSummary[1].RowCount != 2 {
		t.Fatalf("report = %+v", got)
	}
}

func TestGenerate_DeliveredReportIsNotSentAgain(t *testing.T) {
	f := newGenerator(t)
	report := f.projectReport(models.Config{Type: models.TypeFailedRotations, Inputs: map[string]any{}})
	if err := f.reports.MarkDelivered(t.Context(), report.ID, models.StatusCompleted, nil); err != nil {
		t.Fatal(err)
	}
	if err := f.gen.Generate(t.Context(), report.ID); err != nil || len(f.mailer.sent) != 0 {
		t.Fatalf("Generate = %v, sent %d", err, len(f.mailer.sent))
	}
	if err := f.gen.Generate(t.Context(), "missing"); err != nil {
		t.Fatalf("missing report = %v, want skipped", err)
	}
}

func TestGenerate_FailureIsRecordedAndReturned(t *testing.T) {
	f := newGenerator(t)
	f.mailer.err = errors.New("smtp down")
	report := f.projectReport(models.Config{Type: models.TypeFailedRotations, Inputs: map[string]any{}})
	if err := f.gen.Generate(t.Context(), report.ID); err == nil {
		t.Fatal("Generate succeeded, want the mail error")
	}
	got, _ := f.reports.FindByID(t.Context(), report.ID)
	if got.Status != models.StatusFailed || got.ErrorMessage == nil || *got.ErrorMessage != "smtp down" {
		t.Fatalf("report = %+v", got)
	}

	gone := newGenerator(t)
	orphan := gone.reports.Seed(models.NewProjectReport("deleted-project", "user-1",
		[]models.Config{{Type: models.TypeFailedRotations}}, []string{"a@example.com"}))
	if err := gone.gen.Generate(t.Context(), orphan.ID); err == nil {
		t.Fatal("Generate succeeded for a deleted project")
	}
	got, _ = gone.reports.FindByID(t.Context(), orphan.ID)
	if got.Status != models.StatusFailed || *got.ErrorMessage != "Project 'deleted-project' not found" {
		t.Fatalf("orphan = %+v", got)
	}
}

func TestGenerate_ValidationComplianceWithRulesIsNotImplemented(t *testing.T) {
	f := newGenerator(t)
	report := f.projectReport(models.Config{Type: models.TypeSecretValidationCompliance, Inputs: map[string]any{}})
	if err := f.gen.Generate(t.Context(), report.ID); err != nil {
		t.Fatalf("no rules = %v, want an empty report", err)
	}

	g := newGenerator(t)
	g.deps.Rules = fakeRules{n: 1}
	report = g.projectReport(models.Config{Type: models.TypeSecretValidationCompliance, Inputs: map[string]any{}})
	if err := g.gen.Generate(t.Context(), report.ID); err == nil {
		t.Fatal("Generate succeeded with rules it cannot evaluate")
	}
}

func TestGenerate_OrgReportWithPartialRowsAndClickHouseRefusal(t *testing.T) {
	f := newGenerator(t)
	f.reads.ActiveLeases[f.sc.OrgID] = 2
	dup := 4
	f.reads.Warnings[f.sc.OrgID] = []insightsmodels.ProjectWarning{
		{ProjectName: "noisy", ProjectSlug: "noisy", SeverityScore: 4, DuplicatedSecrets: &dup},
		{ProjectName: "clean", ProjectSlug: "clean"},
	}
	report := f.reports.Seed(models.NewOrgReport(f.sc.OrgID, "user-1", []models.Config{
		{Type: models.TypeOrgUsageSummary}, {Type: models.TypeOrgNeedsAttention}, {Type: models.TypeOrgStaticSecretUsage},
	}, []string{"a@example.com"}))
	if err := f.gen.Generate(t.Context(), report.ID); err != nil {
		t.Fatal(err)
	}
	sent := f.mailer.sent[0]
	if sent.targetName != "Acme" || sent.targetType != "organization" ||
		string(sent.attachments[0].Content) != "Active Leases,Users,Machine Identities\r\n2,0,0" ||
		strings.Count(string(sent.attachments[1].Content), "\r\n") != 1 || strings.Count(string(sent.attachments[2].Content), "\r\n") != 12 ||
		!strings.HasSuffix(string(sent.attachments[2].Content), "2026-03-09,0,true") {
		t.Fatalf("email = %+v", sent)
	}

	refused := f.reports.Seed(models.NewOrgReport(f.sc.OrgID, "user-1", []models.Config{{Type: models.TypeOrgAuthMethods}}, nil))
	if err := f.gen.Generate(t.Context(), refused.ID); err == nil {
		t.Fatal("Generate succeeded without ClickHouse")
	}
	got, _ := f.reports.FindByID(t.Context(), refused.ID)
	if *got.ErrorMessage != "The 'Auth Methods (Past 7 Days)' report requires audit logs to be stored in ClickHouse, which is not enabled on this instance" {
		t.Fatalf("message = %q", *got.ErrorMessage)
	}
}

func TestGenerate_SecretAccessLog(t *testing.T) {
	f := newGenerator(t)
	f.deps.Events = fakeEvents{events: []service.AuditEvent{{
		CreatedAt: f.now, Actor: "user", ActorMetadata: map[string]any{"email": "ada@example.com"}, EventType: "get-secret",
		EventMetadata: map[string]any{"secretKey": "API_KEY", "environment": "dev", "secretPath": "/"}, IPAddress: "1.2.3.4",
	}}}
	report := f.projectReport(models.Config{Type: models.TypeSecretAccessLog, Inputs: map[string]any{}})
	if err := f.gen.Generate(t.Context(), report.ID); err != nil {
		t.Fatal(err)
	}
	want := "Timestamp,Actor Type,Actor Name,Actor Email,Event Type,Secret Key,Environment,Secret Path,IP Address\r\n" +
		"2026-03-11T12:00:00.000Z,user,ada@example.com,ada@example.com,get-secret,API_KEY,dev,/,1.2.3.4"
	if got := string(f.mailer.sent[0].attachments[0].Content); got != want {
		t.Fatalf("CSV = %q", got)
	}
}
