package server

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/microsoftteams"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/slack"
	workflowhandler "github.com/infisical/api/internal/domain/platform/workflowintegration/handler"
	workflowservice "github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	workflowstore "github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/cron"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// WorkflowIntegrationServiceName resolves the lookups products use for an integration ID they
// store: Resolve[*workflowservice.Service].
const WorkflowIntegrationServiceName = "platform/workflow-integrations"

const (
	SlackIntegrationServiceName          = WorkflowIntegrationServiceName + "/slack"
	SlackInteractionsServiceName         = WorkflowIntegrationServiceName + "/slack-interactions"
	MicrosoftTeamsIntegrationServiceName = WorkflowIntegrationServiceName + "/microsoft-teams"
	ChatDeliveryServiceName              = WorkflowIntegrationServiceName + "/chat-delivery"
)

func init() {
	var handler *workflowhandler.Handler
	var slackHandler *workflowhandler.Slack
	var interactions *workflowservice.SlackInteractions
	var teamsHandler *workflowhandler.MicrosoftTeams
	var teamsService *workflowservice.MicrosoftTeams
	var stopTeamsSync func()
	RegisterDomain(Domain{
		Name: WorkflowIntegrationServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			db, cfg := w.Infra.DB, w.Infra.Config
			st := workflowstore.NewPostgres(pgtx.PoolConn(db))
			orgPermission := workflowOrgPermission{w.Services.Platform.Permission}
			svc := workflowservice.New(&workflowservice.Deps{
				Store: st, Permission: orgPermission,
			})
			Provide(w, WorkflowIntegrationServiceName, svc)
			handler = workflowhandler.New(svc)
			settings := workflowSlackConfig{w}
			client := slack.New(egress.Policy{}, cfg.AuthSecret, w.Logger)
			slackSvc := workflowservice.NewSlackIntegration(w.Logger, &workflowservice.SlackDeps{
				Store: st, Tx: pgtx.NewRunner(db, workflowstore.NewPostgres), Permission: orgPermission,
				Config: settings, Keys: workflowTokenKeys{w}, Client: client, Limits: workflowSlackLimits{w},
				SiteURL: cfg.SiteURL, IsCloud: cfg.IsCloud,
			})
			interactions = workflowservice.NewSlackInteractions(context.WithoutCancel(ctx), w.Logger, &workflowservice.SlackInteractionDeps{
				Config: settings, Store: st, Now: time.Now,
			})
			Provide(w, SlackIntegrationServiceName, slackSvc)
			Provide(w, SlackInteractionsServiceName, interactions)
			slackHandler = workflowhandler.NewSlack(slackSvc, interactions, workflowSlackAudit{w.Services.Platform.AuditLog})
			teams := microsoftteams.New(egress.Policy{AllowInternal: cfg.AllowInternalIPConnections}, w.Logger)
			teamsService = workflowservice.NewMicrosoftTeams(w.Logger, &workflowservice.TeamsDeps{
				Store: st, Tx: pgtx.NewRunner(db, workflowstore.NewPostgres), Permission: orgPermission,
				Keys: workflowTokenKeys{w}, Config: workflowTeamsConfig{w}, Tokens: teams, Catalog: teams,
				Cards: teams, Bot: microsoftteams.NewBot(teams, w.Logger), Limits: workflowSlackLimits{w}, Now: time.Now,
			})
			Provide(w, MicrosoftTeamsIntegrationServiceName, teamsService)
			Provide(w, ChatDeliveryServiceName, workflowservice.NewChatDelivery(w.Logger, &workflowservice.ChatDeliveryDeps{
				Store: st, Config: settings, Keys: workflowTokenKeys{w}, Messages: client, Users: client, Views: client, Teams: teamsService,
			}))
			teamsHandler = workflowhandler.NewMicrosoftTeams(teamsService, workflowTeamsAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/workflow-integrations", func(r *route.Router) {
				handler.Register(r)
				r.Route("/slack", slackHandler.Register)
				r.Route("/microsoft-teams", teamsHandler.Register)
			})
		},
		Start: func(ctx context.Context, w *Wiring) error {
			if err := teamsService.SyncBotWithConfig(ctx); err != nil {
				w.Logger.ErrorContext(ctx, "Unable to initialize Microsoft Teams bot", "err", err)
			}
			if !w.Infra.Config.IsProductionMode {
				return nil
			}
			var err error
			stopTeamsSync, err = cron.StartLocalRefresh(w.Logger, cron.LocalRefresh{
				Name: "microsoft-teams-config-sync", Interval: 5 * time.Minute, Task: teamsService.SyncBotWithConfig,
			})
			return err
		},
		Stop: func(context.Context) {
			if stopTeamsSync != nil {
				stopTeamsSync()
			}
			if interactions != nil {
				interactions.Stop()
			}
		},
	})
}

// TODO(port): instance-config-core. Read credentials from the current instance config.
type workflowTeamsConfig struct{ w *Wiring }

func (c workflowTeamsConfig) TeamsCredentials(ctx context.Context) (microsoftteams.Credentials, time.Time, error) {
	var appID, secret, botID []byte
	var updated time.Time
	err := pgtx.PoolConn(c.w.Infra.DB).Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "encryptedMicrosoftTeamsAppId", "encryptedMicrosoftTeamsClientSecret", "encryptedMicrosoftTeamsBotId", "updatedAt"
		FROM super_admin LIMIT 1`).Scan(&appID, &secret, &botID, &updated)
	if errors.Is(err, pgx.ErrNoRows) {
		return microsoftteams.Credentials{}, time.Time{}, nil
	}
	if err != nil {
		return microsoftteams.Credentials{}, time.Time{}, errutil.DatabaseErr("Failed to load Microsoft Teams settings").WithErr(err)
	}
	var credentials microsoftteams.Credentials
	root := lazyRootKeyCipher(workflowSlackConfig(c))
	for _, setting := range []struct {
		encrypted []byte
		value     *string
	}{
		{appID, &credentials.AppID}, {secret, &credentials.ClientSecret}, {botID, &credentials.BotID},
	} {
		if len(setting.encrypted) == 0 {
			continue
		}
		decrypted, err := root.Decrypt(setting.encrypted)
		if err != nil {
			return microsoftteams.Credentials{}, time.Time{}, err
		}
		*setting.value = string(decrypted)
	}
	return credentials, updated, nil
}

type workflowTeamsAudit struct{ service *audit.Service }

func (a workflowTeamsAudit) RecordTeamsEvent(ctx context.Context, actor *auth.Identity, event audit.EventType, metadata any) {
	a.service.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: event, Metadata: metadata}})
}

// workflowOrgPermission checks the organization Settings subject from the actor's organization roles.
// TODO(port): organizations. Replace with the organization permission service to inherit its full org policy.
type workflowOrgPermission struct{ permission *permission.Service }

func (p workflowOrgPermission) AssertSettings(ctx context.Context, actor *auth.Identity, action workflowservice.SettingsAction, orgID string) error {
	if orgID != "" && orgID != actor.OrgID.String() {
		return errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	const subject = "settings"
	if err := assertOrgRole(ctx, p.permission, actor, string(action), subject); err != nil {
		return err
	}
	if _, delegated := actor.DelegatedOAuthScopes(); delegated {
		return audit.Denied(errutil.PermissionDenied(string(action), subject, []any{}), audit.Denial{Action: string(action), Subject: subject})
	}
	return nil
}

// TODO(port): instance-config-core. Read the instance's current settings until its service is ported.
type workflowSlackConfig struct{ w *Wiring }

func (c workflowSlackConfig) SlackCredentials(ctx context.Context) (slack.Credentials, error) {
	cfg := c.w.Infra.Config
	var clientID, clientSecret, signingSecret []byte
	err := pgtx.PoolConn(c.w.Infra.DB).Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "encryptedSlackClientId", "encryptedSlackClientSecret", "encryptedSlackSigningSecret"
		FROM super_admin LIMIT 1`).Scan(&clientID, &clientSecret, &signingSecret)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return slack.Credentials{}, errutil.DatabaseErr("Failed to load Slack settings").WithErr(err)
	}
	credentials := slack.Credentials{
		ClientID: strings.TrimSpace(cfg.WorkflowSlackClientID), ClientSecret: strings.TrimSpace(cfg.WorkflowSlackClientSecret),
		SigningSecret: strings.TrimSpace(cfg.WorkflowSlackSigningSecret),
	}
	root := lazyRootKeyCipher(c)
	for _, setting := range []struct {
		encrypted []byte
		value     *string
	}{{clientID, &credentials.ClientID}, {clientSecret, &credentials.ClientSecret}, {signingSecret, &credentials.SigningSecret}} {
		if setting.encrypted == nil {
			continue
		}
		decrypted, err := root.Decrypt(setting.encrypted)
		if err != nil {
			return slack.Credentials{}, err
		}
		if len(decrypted) != 0 {
			*setting.value = string(decrypted)
		}
	}
	return credentials, nil
}

func (c workflowSlackConfig) SlackCommandsEnabled(ctx context.Context) (bool, error) {
	var enabled bool
	err := pgtx.PoolConn(c.w.Infra.DB).Reader(pgtx.Replica).QueryRow(ctx, `SELECT "slackCommandsEnabled" FROM super_admin LIMIT 1`).Scan(&enabled)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, errutil.DatabaseErr("Failed to load Slack settings").WithErr(err)
	}
	return enabled, nil
}

type workflowTokenKeys struct{ w *Wiring }

func (k workflowTokenKeys) OrgTokenCipher(ctx context.Context, orgID string) (workflowservice.OrgTokenCipher, error) {
	id, err := uuid.Parse(orgID)
	if err != nil {
		return nil, errutil.BadRequest("Invalid organization ID")
	}
	return Resolve[*kmsservice.DataKeys](k.w, KmsCoreDataKeys).OrganizationCipher(ctx, id)
}

type workflowSlackLimits struct{ w *Wiring }

func (l workflowSlackLimits) GetResourceLimits(ctx context.Context, orgID string) license.ResourceLimits {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID)
}

type workflowSlackAudit struct{ service *audit.Service }

func (a workflowSlackAudit) RecordSlackEvent(ctx context.Context, actor *auth.Identity, event audit.EventType, metadata any) {
	a.service.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{Type: event, Metadata: metadata}})
}
