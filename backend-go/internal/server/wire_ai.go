package server

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/ai/anthropic"
	aihandler "github.com/infisical/api/internal/domain/platform/ai/handler"
	aimodels "github.com/infisical/api/internal/domain/platform/ai/models"
	aiservice "github.com/infisical/api/internal/domain/platform/ai/service"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpclient"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
)

// AiServiceName resolves the judge and structured-output calls: Resolve[*aiservice.AI].
const AiServiceName = "platform/ai"

func init() {
	var handler *aihandler.Handler
	RegisterDomain(Domain{
		Name: AiServiceName,
		Build: func(_ context.Context, w *Wiring) error {
			deps := &aiservice.Deps{
				Permission:    aiOrgPermission{w.Services.Platform.Permission},
				Organizations: aiOrganizations{w.Infra.DB},
				Connections:   aiConnections{w: w, permission: w.Services.Platform.Permission},
				ModelClient:   aiModelClient{w: w},
				Now:           time.Now,
			}
			Provide(w, AiServiceName, aiservice.NewAI(w.Logger, deps))
			handler = aihandler.New(aiservice.NewOrgAiConfig(deps), aiAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/organization", handler.Register) },
	})
}

// aiOrgPermission checks the organization Settings subject from the actor's organization roles.
// TODO(port): organizations. Replace with the organization permission service.
type aiOrgPermission struct{ permission *permission.Service }

func assertOrgRole(ctx context.Context, permissions *permission.Service, actor *auth.Identity, action, subject string) error {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	roles, member, err := permissions.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return err
	}
	if !member || len(roles) == 0 {
		return errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			actor.OrgID, actor.Actor)
	}
	if !orgRolesCan(roles, action, subject) {
		return auditlog.Denied(errutil.PermissionDenied(action, subject, []any{}), auditlog.Denial{Action: action, Subject: subject})
	}
	return nil
}

func (p aiOrgPermission) AssertSettings(ctx context.Context, actor *auth.Identity, action aiservice.SettingsAction) error {
	return assertOrgRole(ctx, p.permission, actor, string(action), "settings")
}

// aiOrganizations reads and writes the AI columns of the organization row.
// TODO(port): organizations. Replace with findAiSettings / updateAiSettings of that unit.
type aiOrganizations struct{ db pg.DB }

func (o aiOrganizations) FindAiSettings(ctx context.Context, orgID string) (*aimodels.Settings, error) {
	var connectionID, model *string
	err := o.db.Replica().QueryRow(ctx,
		`SELECT "aiConnectionId"::text, "aiModel" FROM organizations WHERE id = @orgId`, pgx.NamedArgs{"orgId": orgID}).Scan(&connectionID, &model)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // an absent organization has no AI settings
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load the organization's AI settings").WithErrf("aiOrganizations.FindAiSettings(%s): %w", orgID, err)
	}
	settings := &aimodels.Settings{}
	if connectionID != nil {
		settings.ConnectionID = *connectionID
	}
	if model != nil {
		settings.Model = *model
	}
	return settings, nil
}

func (o aiOrganizations) UpdateAiSettings(ctx context.Context, orgID string, settings *aimodels.Settings) error {
	var connectionID, model *string
	if settings != nil {
		connectionID, model = &settings.ConnectionID, &settings.Model
	}
	_, err := o.db.Primary().Exec(ctx,
		`UPDATE organizations SET "aiConnectionId" = @connectionId, "aiModel" = @model WHERE id = @orgId`,
		pgx.NamedArgs{"orgId": orgID, "connectionId": connectionID, "model": model})
	if err != nil {
		return errutil.DatabaseErr("Failed to save the organization's AI settings").WithErrf("aiOrganizations.UpdateAiSettings(%s): %w", orgID, err)
	}
	return nil
}

// aiConnections reads Anthropic app connections straight from app_connections.
// TODO(port): app-connections. Replace with connectionAccessService (findById, connect, reveal). Until
// then Connect checks the organization role's Connect action without per-connection conditions, and
// a project-level connection cannot be used.
type aiConnections struct {
	w          *Wiring
	permission *permission.Service
}

type storedAiConnection struct {
	aimodels.Connection
	encryptedCredentials []byte
}

func (c aiConnections) find(ctx context.Context, connectionID string) (*storedAiConnection, error) {
	if _, err := uuid.Parse(connectionID); err != nil {
		return nil, nil //nolint:nilnil // no connection has a malformed ID
	}
	var stored storedAiConnection
	var projectID *string
	err := c.w.Infra.DB.Replica().QueryRow(ctx,
		`SELECT id::text, name, "orgId"::text, app, "projectId", "encryptedCredentials" FROM app_connections WHERE id = @id`,
		pgx.NamedArgs{"id": connectionID}).
		Scan(&stored.ID, &stored.Name, &stored.OrgID, &stored.App, &projectID, &stored.encryptedCredentials)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent connection
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load the App Connection").WithErrf("aiConnections.find(%s): %w", connectionID, err)
	}
	if projectID != nil {
		stored.ProjectID = *projectID
	}
	return &stored, nil
}

func (c aiConnections) FindByID(ctx context.Context, connectionID string) (*aimodels.Connection, error) {
	stored, err := c.find(ctx, connectionID)
	if err != nil || stored == nil {
		return nil, err
	}
	return &stored.Connection, nil
}

func (c aiConnections) decrypt(ctx context.Context, stored *storedAiConnection) (*aiservice.AnthropicConnection, error) {
	if stored.ProjectID != "" {
		return nil, errutil.NotImplemented("Using a project-level App Connection for AI is not implemented in the Go backend yet")
	}
	orgID, err := uuid.Parse(stored.OrgID)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the App Connection").WithErrf("aiConnections.decrypt: %w", err)
	}
	cipher, err := Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	plaintext, err := cipher.Decrypt(stored.encryptedCredentials)
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the App Connection").WithErrf("aiConnections.decrypt(%s): %w", stored.ID, err)
	}
	var credentials struct {
		APIKey string `json:"apiKey"`
	}
	if err := json.Unmarshal(plaintext, &credentials); err != nil {
		return nil, errutil.InternalServer("Failed to read the App Connection").WithErrf("aiConnections.decrypt(%s): %w", stored.ID, err)
	}
	return &aiservice.AnthropicConnection{ID: stored.ID, Name: stored.Name, APIKey: credentials.APIKey}, nil
}

func (c aiConnections) Connect(ctx context.Context, connectionID string, actor *auth.Identity) (*aiservice.AnthropicConnection, error) {
	stored, err := c.find(ctx, connectionID)
	if err != nil {
		return nil, err
	}
	if stored == nil || stored.OrgID != actor.OrgID.String() {
		return nil, errutil.NotFound("Could not find App Connection with ID '%s'", connectionID)
	}
	if stored.App != aimodels.AnthropicApp {
		return nil, errutil.BadRequest("App Connection with ID '%s' is not for Anthropic", connectionID)
	}
	if stored.ProjectID == "" {
		if err := assertOrgRole(ctx, c.permission, actor, "connect", "app-connections"); err != nil {
			return nil, err
		}
	}
	return c.decrypt(ctx, stored)
}

func (c aiConnections) Reveal(ctx context.Context, connectionID string) (*aiservice.AnthropicConnection, error) {
	stored, err := c.find(ctx, connectionID)
	if err != nil || stored == nil {
		return nil, err
	}
	return c.decrypt(ctx, stored)
}

// aiModelClient resolves the outbound client per call: the egress domain's Build may run later.
type aiModelClient struct{ w *Wiring }

func (m aiModelClient) client() *anthropic.Client {
	return anthropic.New(m.w.Logger, Resolve[*httpclient.Client](m.w, OutboundClient))
}

func (m aiModelClient) ListModels(ctx context.Context, connection *aiservice.AnthropicConnection) ([]string, error) {
	return m.client().ListModels(ctx, connection.APIKey)
}

func (m aiModelClient) CreateMessage(
	ctx context.Context, connection *aiservice.AnthropicConnection, body *anthropic.MessageRequest, timeout time.Duration,
) (*anthropic.MessageResponse, error) {
	return m.client().CreateMessage(ctx, connection.APIKey, body, timeout)
}

func (aiModelClient) DescribeError(err error) aiservice.ModelCallError {
	described := aiservice.ModelCallError{Message: anthropic.ErrorMessage(err)}
	var call *anthropic.CallError
	if errors.As(err, &call) {
		described.Code, described.Status = call.Code(), call.Status
	}
	return described
}

type aiAudit struct{ audit *auditlog.Service }

func (a aiAudit) RecordUpdate(ctx context.Context, actor *auth.Identity, config *aimodels.OrgAiConfig) error {
	var metadata auditlog.OrgAiConfigUpdateEventMetadata
	if config != nil {
		metadata = auditlog.OrgAiConfigUpdateEventMetadata{ConnectionID: &config.ConnectionID, ConnectionName: &config.ConnectionName, Model: &config.Model}
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		Event: auditlog.Event{Type: auditlog.EventTypeUpdateOrgAiConfig, Metadata: metadata},
	})
}
