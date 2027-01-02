package server

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectservice "github.com/infisical/api/internal/domain/platform/projects/service"
	arhandler "github.com/infisical/api/internal/domain/secretsmanager/auditreport/handler"
	arservice "github.com/infisical/api/internal/domain/secretsmanager/auditreport/service"
	arstore "github.com/infisical/api/internal/domain/secretsmanager/auditreport/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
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
			return nil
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
