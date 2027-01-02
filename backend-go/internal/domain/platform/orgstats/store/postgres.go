package store

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/orgstats/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// liveProject joins the organization's projects of one product that are not pending deletion.
const liveProject = ` JOIN projects p ON p.id = r."projectId" WHERE p."orgId"::text = @orgId AND p."deleteAfter" IS NULL AND p.type = @type`

func (s *postgres) Stats(ctx context.Context, orgID string) (*models.Stats, error) {
	stats := &models.Stats{ProjectsByType: map[models.ProjectType]int{}}
	db := s.conn.Reader(pgtx.Replica)

	counts := []struct {
		name  string
		into  *int
		kind  models.ProjectType
		query string
	}{
		{"secrets", &stats.Secrets, models.ProjectTypeSecretManager, `
			SELECT COUNT(s.id) FROM secrets_v2 s
			JOIN secret_folders sf ON s."folderId" = sf.id
			JOIN project_environments r ON sf."envId" = r.id AND r."deleteAfter" IS NULL` + liveProject},
		{"environments", &stats.Environments, models.ProjectTypeSecretManager,
			`SELECT COUNT(r.id) FROM project_environments r` + liveProject + ` AND r."deleteAfter" IS NULL`},
		{"certificates", &stats.Certificates, models.ProjectTypeCertificateManager,
			`SELECT COUNT(r.id) FROM certificates r` + liveProject + ` AND r."deletedAt" IS NULL`},
		{"certificate authorities", &stats.CertificateAuthorities, models.ProjectTypeCertificateManager,
			`SELECT COUNT(r.id) FROM certificate_authorities r` + liveProject},
		{"signers", &stats.Signers, models.ProjectTypeCertificateManager, `SELECT COUNT(r.id) FROM pki_signers r` + liveProject},
		// TODO(port): kms. The KMS domain owns this count (countProjectKeysInOrg).
		{"kms keys", &stats.KMSKeys, models.ProjectTypeKMS, `SELECT COUNT(r.id) FROM kms_keys r` + liveProject},
		{"kmip clients", &stats.KMIPClients, models.ProjectTypeKMS, `SELECT COUNT(r.id) FROM kmip_clients r` + liveProject},
		{"data sources", &stats.ScanningDataSources, models.ProjectTypeSecretScanning,
			`SELECT COUNT(r.id) FROM secret_scanning_data_sources r` + liveProject},
		{"scanning resources", &stats.ScanningResources, models.ProjectTypeSecretScanning, `
			SELECT COUNT(res.id) FROM secret_scanning_resources res
			JOIN secret_scanning_data_sources r ON res."dataSourceId" = r.id` + liveProject},
		{"pam accounts", &stats.PAMAccounts, models.ProjectTypePAM, `SELECT COUNT(r.id) FROM pam_accounts r` + liveProject},
		{"pam account templates", &stats.PAMAccountTemplates, models.ProjectTypePAM,
			`SELECT COUNT(r.id) FROM pam_account_templates r` + liveProject},
		{"pam folders", &stats.PAMFolders, models.ProjectTypePAM, `SELECT COUNT(r.id) FROM pam_folders r` + liveProject},
		// Services and skills a session created for itself are not the organization's own.
		{"agent vault services", &stats.AgentVaultServices, models.ProjectTypeAgentVault,
			`SELECT COUNT(r.id) FROM agent_vault_services r` + liveProject + ` AND r."sessionId" IS NULL`},
		{"agent vault skills", &stats.AgentVaultSkills, models.ProjectTypeAgentVault,
			`SELECT COUNT(r.id) FROM agent_vault_skills r` + liveProject + ` AND r."sessionId" IS NULL`},
	}
	for _, count := range counts {
		args := pgx.NamedArgs{"orgId": orgID, "type": string(count.kind)}
		if err := db.QueryRow(ctx, count.query, args).Scan(count.into); err != nil {
			return nil, failed("count "+count.name, err)
		}
	}

	rows, err := db.Query(ctx,
		`SELECT type, COUNT(id) FROM projects WHERE "orgId"::text = @orgId AND "deleteAfter" IS NULL GROUP BY type`,
		pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, failed("count projects by type", err)
	}
	var (
		kind  string
		total int
	)
	_, err = pgx.ForEachRow(rows, []any{&kind, &total}, func() error {
		stats.ProjectsByType[models.ProjectType(kind)] = total
		return nil
	})
	if err != nil {
		return nil, failed("count projects by type", err)
	}
	return stats, nil
}

func (s *postgres) ScanningFindings(ctx context.Context, orgID string) (int, error) {
	var total int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT COUNT(f.id) FROM secret_scanning_findings f
		JOIN secret_scanning_resources res ON f."resourceId" = res.id
		JOIN secret_scanning_data_sources r ON res."dataSourceId" = r.id`+liveProject,
		pgx.NamedArgs{"orgId": orgID, "type": string(models.ProjectTypeSecretScanning)}).Scan(&total)
	if err != nil {
		return 0, failed("count scanning findings", err)
	}
	return total, nil
}

func failed(op string, err error) error {
	return errutil.DatabaseErr("Failed to count organization resources").WithErrf("orgstats store: %s: %w", op, err)
}
