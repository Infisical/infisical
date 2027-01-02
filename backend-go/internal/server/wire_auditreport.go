package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	auditlogmodels "github.com/infisical/api/internal/domain/platform/auditlog/models"
	auditlogstore "github.com/infisical/api/internal/domain/platform/auditlog/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectservice "github.com/infisical/api/internal/domain/platform/projects/service"
	arhandler "github.com/infisical/api/internal/domain/secretsmanager/auditreport/handler"
	arservice "github.com/infisical/api/internal/domain/secretsmanager/auditreport/service"
	arstore "github.com/infisical/api/internal/domain/secretsmanager/auditreport/store"
	insightsstore "github.com/infisical/api/internal/domain/secretsmanager/insights/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

func init() {
	var handler *arhandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/auditreport",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			svc := arservice.New(ctx, w.Logger, &arservice.Deps{
				Store: arstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) arservice.Stores {
					return arservice.Stores{Reports: arstore.NewPostgres(c)}
				}),
				Permissions:         auditReportPermissions{w: w, secrets: integrationPermission{w: w, db: w.Infra.DB}},
				Plans:               auditReportPlans{w},
				Projects:            auditReportProjects{w},
				Users:               auditReportUsers{w.Infra.DB},
				Queue:               auditReportQueue{w.Infra.Queue},
				ClickHouseAuditLogs: cfg.ClickhouseURL != "" && cfg.ClickhouseAuditLogEnabled,
			})
			handler = arhandler.New(svc, w.Services.Platform.AuditLog)

			events, err := auditReportEventReader(w)
			if err != nil {
				return err
			}
			generator := arservice.NewGenerator(w.Logger, &arservice.GeneratorDeps{
				Reports:    arstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Reads:      insightsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Events:     auditReportEvents{events},
				Targets:    auditReportTargets{w.Infra.DB},
				Decrypter:  auditReportDecrypter{w},
				Rules:      auditReportRules{w.Infra.DB},
				Mailer:     auditReportMailer{w},
				ClickHouse: cfg.ClickhouseURL != "" && cfg.ClickhouseAuditLogEnabled,
			})
			return w.Infra.Queue.StartWorker(queue.QueueAuditReportGeneration, func(ctx context.Context, job *queue.Job) error {
				var payload struct {
					AuditReportID string `json:"auditReportId"`
				}
				if err := job.Decode(&payload); err != nil {
					return err
				}
				return generator.Generate(ctx, payload.AuditReportID)
			}, queue.WorkerOptions{Concurrency: 2, Limiter: &queue.RateLimit{Max: 10, Duration: time.Minute}})
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/insights", handler.Register)
		},
	})
}

const projectInsightsSubject = "insights"

type auditReportPermissions struct {
	w       *Wiring
	secrets integrationPermission
}

type subjectChecker struct {
	rules   *casl.Ability
	subject string
}

func (c subjectChecker) Can(action string) bool     { return c.rules.Can(action, c.subject, nil) }
func (c subjectChecker) Assert(action string) error { return c.rules.Assert(action, c.subject, nil) }

func (p auditReportPermissions) Project(ctx context.Context, actor *auth.Identity, projectID string) (arservice.Checker, error) {
	rules, err := p.secrets.secretsRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return subjectChecker{rules: rules, subject: projectInsightsSubject}, nil
}

func (p auditReportPermissions) Org(ctx context.Context, actor *auth.Identity) (arservice.Checker, error) {
	perm, err := Resolve[*orgpermission.Service](p.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return nil, err
	}
	return subjectChecker{rules: perm.Ability, subject: string(orgpermission.SubjectSecretsManagementInsights)}, nil
}

type auditReportPlans struct{ w *Wiring }

func (p auditReportPlans) HasInsights(ctx context.Context, orgID uuid.UUID) bool {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID.String()).Has(licensemodels.FeatureSecretAccessInsights)
}

type auditReportProjects struct{ w *Wiring }

func (p auditReportProjects) UsesSecretV2Bridge(ctx context.Context, projectID string) (bool, bool, error) {
	project, err := Resolve[*projectservice.Service](p.w, ProvidedProjects).FindProject(ctx, projectID)
	if err != nil || project == nil {
		return false, false, err
	}
	return true, project.Version() == projectmodels.VersionV3, nil
}

// TODO(port): user-accounts — userDAL.findById and orgDAL.findOrgMembersByUsername, read directly
// until those services expose them.
type auditReportUsers struct{ db pg.DB }

func (u auditReportUsers) Email(ctx context.Context, userID uuid.UUID) (*string, error) {
	var email *string
	err := u.db.Replica().QueryRow(ctx, `SELECT email FROM users WHERE id = $1`, userID).Scan(&email)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find user").WithErrf("auditReportUsers.Email(id=%s): %w", userID, err)
	}
	return email, nil
}

func (u auditReportUsers) OrgMemberIDsByUsername(ctx context.Context, orgID uuid.UUID, usernames []string) (map[string]uuid.UUID, error) {
	rows, err := u.db.Replica().Query(ctx, `
		SELECT DISTINCT u.id, u.username, u.email FROM memberships m
		JOIN users u ON u.id = m."actorUserId"
		JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m."scopeOrgId" = $1 AND m.scope = 'organization' AND m."actorUserId" IS NOT NULL
		  AND u."isGhost" = false AND u.username = ANY($2)`, orgID, usernames)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find org members").WithErrf("auditReportUsers.OrgMemberIDsByUsername: %w", err)
	}
	defer rows.Close()
	out := map[string]uuid.UUID{}
	for rows.Next() {
		var id uuid.UUID
		var username string
		var email *string
		if err := rows.Scan(&id, &username, &email); err != nil {
			return nil, errutil.DatabaseErr("Failed to find org members").WithErrf("auditReportUsers.OrgMemberIDsByUsername: %w", err)
		}
		out[strings.ToLower(username)] = id
		if email != nil {
			out[strings.ToLower(*email)] = id
		}
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find org members").WithErrf("auditReportUsers.OrgMemberIDsByUsername: %w", err)
	}
	return out, nil
}

type auditReportQueue struct{ q queue.Producer }

func (a auditReportQueue) EnqueueGeneration(ctx context.Context, reportID string) error {
	return a.q.Enqueue(ctx, queue.QueueAuditReportGeneration, queue.JobGenerateAuditReport,
		map[string]string{"auditReportId": reportID},
		queue.JobOptions{JobID: fmt.Sprintf("audit-report-%s", reportID), Attempts: 3,
			Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: 5 * time.Second}})
}

// TODO(port): audit-log-storage - the secret access log reads through auditLogAnalyticsService in
// TypeScript; until the analytics service is ported this builds the same reader the audit log pages use.
func auditReportEventReader(w *Wiring) (auditlogstore.Reader, error) {
	cfg := w.Infra.Config
	if !cfg.ClickhouseAuditLogEnabled || cfg.ClickhouseURL == "" {
		return auditlogstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)), nil
	}
	return auditlogstore.NewClickHouse(w.Logger, &http.Client{Timeout: clickHouseRequestTimeout}, auditlogstore.ClickHouseConfig{
		URL: cfg.ClickhouseURL, TableName: cfg.ClickhouseAuditLogTableName,
	})
}

type auditReportEvents struct{ reader auditlogstore.Reader }

func (e auditReportEvents) ListProjectEvents(ctx context.Context, orgID, projectID string, eventTypes []string, start, end time.Time, limit int) ([]arservice.AuditEvent, error) {
	logs, err := e.reader.Find(ctx, &auditlogmodels.Filter{OrgID: orgID, ProjectID: projectID, EventTypes: eventTypes,
		StartDate: start, EndDate: end}, auditlogmodels.Page{Limit: limit})
	if err != nil {
		return nil, err
	}
	out := make([]arservice.AuditEvent, 0, len(logs))
	for _, l := range logs {
		out = append(out, arservice.AuditEvent{CreatedAt: l.CreatedAt, Actor: l.Actor, ActorMetadata: l.ActorMetadata,
			EventType: l.EventType, EventMetadata: l.EventMetadata, IPAddress: l.IPAddress})
	}
	return out, nil
}

// TODO(port): projects / organizations - projectDAL.findById and orgDAL.findOrgById, read directly.
type auditReportTargets struct{ db pg.DB }

func (t auditReportTargets) Project(ctx context.Context, projectID string) (string, string, bool, error) {
	var name, orgID string
	err := t.db.Replica().QueryRow(ctx, `SELECT name, "orgId"::text FROM projects WHERE id = $1`, projectID).Scan(&name, &orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, errutil.DatabaseErr("Failed to find project").WithErrf("auditReportTargets.Project(id=%s): %w", projectID, err)
	}
	return name, orgID, true, nil
}

func (t auditReportTargets) Org(ctx context.Context, orgID string) (string, bool, error) {
	var name string
	err := t.db.Replica().QueryRow(ctx, `SELECT name FROM organizations WHERE id::text = $1`, orgID).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to find organization").WithErrf("auditReportTargets.Org(id=%s): %w", orgID, err)
	}
	return name, true, nil
}

type auditReportDecrypter struct{ w *Wiring }

func (d auditReportDecrypter) DecryptProjectValue(ctx context.Context, projectID string, cipherText []byte) ([]byte, error) {
	cipher, err := Resolve[*kmsservice.DataKeys](d.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(cipherText)
}

// TODO(port): secret-validation-rules - secretValidationRuleDAL.find, read directly.
type auditReportRules struct{ db pg.DB }

func (r auditReportRules) CountActiveStaticRules(ctx context.Context, projectID string) (int, error) {
	var n int
	if err := r.db.Replica().QueryRow(ctx, `SELECT count(*) FROM secret_validation_rules
		WHERE "projectId" = $1 AND "isActive" = true AND type = 'static-secrets'`, projectID).Scan(&n); err != nil {
		return 0, errutil.DatabaseErr("Failed to find secret validation rules").WithErrf("auditReportRules.CountActiveStaticRules: %w", err)
	}
	return n, nil
}

type auditReportMailer struct{ w *Wiring }

func (m auditReportMailer) SendReport(ctx context.Context, recipients []string, targetName, targetType string, reports []arservice.EmailedReport, attachments []arservice.Attachment) error {
	lines := make([]map[string]any, 0, len(reports))
	for _, r := range reports {
		lines = append(lines, map[string]any{"label": r.Label, "rowCount": r.RowCount, "truncated": r.Truncated})
	}
	files := make([]mail.Attachment, 0, len(attachments))
	for _, a := range attachments {
		files = append(files, mail.Attachment{Filename: a.Filename, Content: a.Content, ContentType: "text/csv"})
	}
	_, err := Resolve[mail.Mailer](m.w, Mailer).SendMail(ctx, mail.Message{
		Template: mail.TemplateAuditReport, SubjectLine: "Your Infisical report for " + targetName, Recipients: recipients,
		Substitutions: map[string]any{"targetName": targetName, "targetType": targetType, "reports": lines},
		Attachments:   files,
	})
	return err
}
