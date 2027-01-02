package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// Provider rows share the ID of their workflow_integrations row, and an integration has exactly one of them.
const selectJoined = `
	SELECT w.id::text AS id, w."orgId"::text AS "orgId", w.slug, w.description, w.integration, w.status,
		s."teamId" AS "slackTeamId", s."teamName" AS "slackTeamName", s."slackUserId", s."slackAppId", s."slackBotId",
		s."slackBotUserId", s."botScopes" AS "slackBotScopes", s."encryptedBotAccessToken" AS "slackEncryptedBotAccessToken",
		s."slashCommandsEnabled" AS "slackSlashCommandsEnabled",
		t."tenantId" AS "teamsTenantId", t."internalTeamsAppId" AS "teamsInternalTeamsAppId",
		t."encryptedAccessToken" AS "teamsEncryptedAccessToken", t."accessTokenExpiresAt" AS "teamsAccessTokenExpiresAt",
		t."encryptedBotAccessToken" AS "teamsEncryptedBotAccessToken", t."botAccessTokenExpiresAt" AS "teamsBotAccessTokenExpiresAt"
	FROM workflow_integrations w
	LEFT JOIN slack_integrations s ON s.id = w.id
	LEFT JOIN microsoft_teams_integrations t ON t.id = w.id`

const oldestFirst = ` ORDER BY w."createdAt" ASC, w.id ASC`

type row struct {
	ID                           string     `db:"id"`
	OrgID                        string     `db:"orgId"`
	Slug                         string     `db:"slug"`
	Description                  *string    `db:"description"`
	Integration                  string     `db:"integration"`
	Status                       string     `db:"status"`
	SlackTeamID                  *string    `db:"slackTeamId"`
	SlackTeamName                *string    `db:"slackTeamName"`
	SlackUserID                  *string    `db:"slackUserId"`
	SlackAppID                   *string    `db:"slackAppId"`
	SlackBotID                   *string    `db:"slackBotId"`
	SlackBotUserID               *string    `db:"slackBotUserId"`
	SlackBotScopes               []string   `db:"slackBotScopes"`
	SlackEncryptedBotAccessToken []byte     `db:"slackEncryptedBotAccessToken"`
	SlackSlashCommandsEnabled    *bool      `db:"slackSlashCommandsEnabled"`
	TeamsTenantID                *string    `db:"teamsTenantId"`
	TeamsInternalTeamsAppID      *string    `db:"teamsInternalTeamsAppId"`
	TeamsEncryptedAccessToken    []byte     `db:"teamsEncryptedAccessToken"`
	TeamsAccessTokenExpiresAt    *time.Time `db:"teamsAccessTokenExpiresAt"`
	TeamsEncryptedBotAccessToken []byte     `db:"teamsEncryptedBotAccessToken"`
	TeamsBotAccessTokenExpiresAt *time.Time `db:"teamsBotAccessTokenExpiresAt"`
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (r *row) model() *models.WorkflowIntegration {
	rec := models.Record{
		ID: r.ID, OrgID: r.OrgID, Slug: r.Slug, Description: r.Description,
		Status: models.Status(r.Status), Provider: models.Provider(r.Integration),
	}
	if rec.Provider == models.ProviderSlack {
		rec.Slack = &models.SlackInstallation{
			TeamID: deref(r.SlackTeamID), TeamName: deref(r.SlackTeamName), SlackUserID: deref(r.SlackUserID),
			SlackAppID: deref(r.SlackAppID), SlackBotID: deref(r.SlackBotID), SlackBotUserID: deref(r.SlackBotUserID),
			BotScopes: r.SlackBotScopes, EncryptedBotAccessToken: r.SlackEncryptedBotAccessToken,
			SlashCommandsEnabled: r.SlackSlashCommandsEnabled != nil && *r.SlackSlashCommandsEnabled,
		}
	} else {
		rec.MicrosoftTeams = &models.MicrosoftTeamsInstallation{
			TenantID: deref(r.TeamsTenantID), InternalTeamsAppID: r.TeamsInternalTeamsAppID,
			EncryptedAccessToken: r.TeamsEncryptedAccessToken, AccessTokenExpiresAt: r.TeamsAccessTokenExpiresAt,
			EncryptedBotAccessToken: r.TeamsEncryptedBotAccessToken, BotAccessTokenExpiresAt: r.TeamsBotAccessTokenExpiresAt,
		}
	}
	return models.Restore(rec)
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query workflow integrations").WithErrf("workflowintegration.%s: %w", op, err)
}

func list(ctx context.Context, q pg.Querier, op, sql string, args pgx.NamedArgs) ([]*models.WorkflowIntegration, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, dbErr(op, err)
	}
	collected, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr(op, err)
	}
	integrations := make([]*models.WorkflowIntegration, 0, len(collected))
	for i := range collected {
		integrations = append(integrations, collected[i].model())
	}
	return integrations, nil
}

func first(integrations []*models.WorkflowIntegration, err error) (*models.WorkflowIntegration, error) {
	if err != nil || len(integrations) == 0 {
		return nil, err
	}
	return integrations[0], nil
}

// isID reports whether id can be a row ID; a malformed one matches nothing instead of failing the query.
func isID(id string) bool {
	_, err := uuid.Parse(id)
	return err == nil
}

func (s *postgres) FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.WorkflowIntegration, error) {
	if !isID(id) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return first(list(ctx, s.conn.Reader(from), "FindByID", selectJoined+` WHERE w.id = @id`, pgx.NamedArgs{"id": id}))
}

func (s *postgres) FindByIDForUpdate(ctx context.Context, id string) (*models.WorkflowIntegration, error) {
	if !isID(id) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	// Every write goes through Save, which updates the parent too, so locking the parent covers the
	// provider row. The lock is its own statement: a locking join that waited re-reads only the locked
	// row, and would return the provider row as it was before the transaction it waited on committed.
	var locked string
	err := s.conn.Writer().QueryRow(ctx, `SELECT id::text FROM workflow_integrations WHERE id = @id FOR UPDATE`, pgx.NamedArgs{"id": id}).Scan(&locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("FindByIDForUpdate", err)
	}
	return first(list(ctx, s.conn.Writer(), "FindByIDForUpdate", selectJoined+` WHERE w.id = @id`, pgx.NamedArgs{"id": id}))
}

func (s *postgres) ListByOrg(ctx context.Context, orgID string, filter Filter) ([]*models.WorkflowIntegration, error) {
	sql := selectJoined + ` WHERE w."orgId" = @orgId`
	args := pgx.NamedArgs{"orgId": orgID}
	if filter.Provider != "" {
		sql += ` AND w.integration = @provider`
		args["provider"] = string(filter.Provider)
	}
	if filter.Status != "" {
		sql += ` AND w.status = @status`
		args["status"] = string(filter.Status)
	}
	return list(ctx, s.conn.Reader(pgtx.Replica), "ListByOrg", sql+oldestFirst, args)
}

func (s *postgres) ListByIDs(ctx context.Context, ids []string) ([]*models.WorkflowIntegration, error) {
	valid := make([]string, 0, len(ids))
	for _, id := range ids {
		if isID(id) {
			valid = append(valid, id)
		}
	}
	if len(valid) == 0 {
		return []*models.WorkflowIntegration{}, nil
	}
	return list(ctx, s.conn.Reader(pgtx.Replica), "ListByIDs", selectJoined+` WHERE w.id = ANY(@ids::uuid[])`+oldestFirst, pgx.NamedArgs{"ids": valid})
}

func (s *postgres) CountInOrgTreeOf(ctx context.Context, orgID string, from pgtx.ReadFrom) (int, error) {
	var count int
	err := s.conn.Reader(from).QueryRow(ctx, `
		WITH root AS (SELECT COALESCE("rootOrgId", id) AS id FROM organizations WHERE id = @orgId)
		SELECT count(w.id) FROM workflow_integrations w
		WHERE w."orgId" IN (SELECT o.id FROM organizations o, root WHERE o.id = root.id OR o."rootOrgId" = root.id)`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, dbErr("CountInOrgTreeOf", err)
	}
	return count, nil
}

func (s *postgres) ListMicrosoftTeamsByTenantID(ctx context.Context, tenantID string, from pgtx.ReadFrom) ([]*models.WorkflowIntegration, error) {
	return list(ctx, s.conn.Reader(from), "ListMicrosoftTeamsByTenantID",
		selectJoined+` WHERE w.integration = @provider AND t."tenantId" = @tenantId`+oldestFirst,
		pgx.NamedArgs{"provider": string(models.ProviderMicrosoftTeams), "tenantId": tenantID})
}

func (s *postgres) ListSlackWithSlashCommandsByTeamID(ctx context.Context, teamID string) ([]*models.WorkflowIntegration, error) {
	return list(ctx, s.conn.Reader(pgtx.Replica), "ListSlackWithSlashCommandsByTeamID",
		selectJoined+` WHERE w.integration = @provider AND s."teamId" = @teamId AND s."slashCommandsEnabled" = true`+oldestFirst,
		pgx.NamedArgs{"provider": string(models.ProviderSlack), "teamId": teamID})
}

const slugConstraint = "workflow_integrations_orgid_slug_unique"

func slugConflictOr(err error, slug, op string) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == slugConstraint {
		return errutil.Conflict("%s", SlugConflictMessage(slug)).WithErr(err)
	}
	return dbErr(op, err)
}

func slackArgs(id string, slack *models.SlackInstallation) pgx.NamedArgs {
	scopes := slack.BotScopes
	if scopes == nil {
		scopes = []string{}
	}
	return pgx.NamedArgs{
		"id": id, "teamId": slack.TeamID, "teamName": slack.TeamName, "slackUserId": slack.SlackUserID, "slackAppId": slack.SlackAppID,
		"slackBotId": slack.SlackBotID, "slackBotUserId": slack.SlackBotUserID, "botScopes": scopes,
		"token": slack.EncryptedBotAccessToken, "slashCommandsEnabled": slack.SlashCommandsEnabled,
	}
}

func teamsArgs(id string, teams *models.MicrosoftTeamsInstallation) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": id, "tenantId": teams.TenantID, "internalTeamsAppId": teams.InternalTeamsAppID,
		"accessToken": teams.EncryptedAccessToken, "accessTokenExpiresAt": teams.AccessTokenExpiresAt,
		"botToken": teams.EncryptedBotAccessToken, "botTokenExpiresAt": teams.BotAccessTokenExpiresAt,
	}
}

func (s *postgres) Create(ctx context.Context, integration *models.WorkflowIntegration) error {
	rec := integration.Record()
	w := s.conn.Writer()
	_, err := w.Exec(ctx, `
		INSERT INTO workflow_integrations (id, "orgId", slug, description, integration, status)
		VALUES (@id, @orgId, @slug, @description, @integration, @status)`,
		pgx.NamedArgs{"id": rec.ID, "orgId": rec.OrgID, "slug": rec.Slug, "description": rec.Description,
			"integration": string(rec.Provider), "status": string(rec.Status)})
	if err != nil {
		return slugConflictOr(err, rec.Slug, "Create")
	}
	if rec.Provider == models.ProviderSlack {
		_, err = w.Exec(ctx, `
			INSERT INTO slack_integrations (id, "teamId", "teamName", "slackUserId", "slackAppId", "slackBotId", "slackBotUserId",
				"botScopes", "encryptedBotAccessToken", "slashCommandsEnabled")
			VALUES (@id, @teamId, @teamName, @slackUserId, @slackAppId, @slackBotId, @slackBotUserId, @botScopes, @token, @slashCommandsEnabled)`,
			slackArgs(rec.ID, rec.Slack))
	} else {
		_, err = w.Exec(ctx, `
			INSERT INTO microsoft_teams_integrations (id, "tenantId", "internalTeamsAppId", "encryptedAccessToken", "accessTokenExpiresAt",
				"encryptedBotAccessToken", "botAccessTokenExpiresAt")
			VALUES (@id, @tenantId, @internalTeamsAppId, @accessToken, @accessTokenExpiresAt, @botToken, @botTokenExpiresAt)`,
			teamsArgs(rec.ID, rec.MicrosoftTeams))
	}
	if err != nil {
		return dbErr("Create", err)
	}
	return nil
}

func (s *postgres) Save(ctx context.Context, integration *models.WorkflowIntegration) error {
	rec := integration.Record()
	w := s.conn.Writer()
	_, err := w.Exec(ctx, `UPDATE workflow_integrations SET slug = @slug, description = @description, status = @status WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "slug": rec.Slug, "description": rec.Description, "status": string(rec.Status)})
	if err != nil {
		return slugConflictOr(err, rec.Slug, "Save")
	}
	if rec.Provider == models.ProviderSlack {
		_, err = w.Exec(ctx, `
			UPDATE slack_integrations SET "teamId" = @teamId, "teamName" = @teamName, "slackUserId" = @slackUserId,
				"slackAppId" = @slackAppId, "slackBotId" = @slackBotId, "slackBotUserId" = @slackBotUserId, "botScopes" = @botScopes,
				"encryptedBotAccessToken" = @token, "slashCommandsEnabled" = @slashCommandsEnabled
			WHERE id = @id`, slackArgs(rec.ID, rec.Slack))
	} else {
		_, err = w.Exec(ctx, `
			UPDATE microsoft_teams_integrations SET "tenantId" = @tenantId, "internalTeamsAppId" = @internalTeamsAppId,
				"encryptedAccessToken" = @accessToken, "accessTokenExpiresAt" = @accessTokenExpiresAt,
				"encryptedBotAccessToken" = @botToken, "botAccessTokenExpiresAt" = @botTokenExpiresAt
			WHERE id = @id`, teamsArgs(rec.ID, rec.MicrosoftTeams))
	}
	if err != nil {
		return dbErr("Save", err)
	}
	return nil
}

func (s *postgres) Delete(ctx context.Context, id string) error {
	if !isID(id) {
		return nil
	}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM workflow_integrations WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("Delete", err)
	}
	return nil
}
