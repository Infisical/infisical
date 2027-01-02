// Package service holds what the provider lookup routes share: loading a connection as an actor
// (Access) and the per-provider lookups built on it.
//
// The create/update/delete routes and the provider catalog belong to the app-connections core
// capability; this package only reads connections and saves credentials a provider refreshed.
// Spec: backend/src/domains/platform/app-connections/ce/services/connection-access/service.ts.
package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// ConnectPermission checks the Connect action on a connection: against the project's permissions
// for a project connection, the organization's otherwise.
type ConnectPermission interface {
	AssertConnect(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectID *string) error
}

// Plan answers whether an organization's plan includes enterprise app connections.
type Plan interface {
	HasEnterpriseAppConnections(ctx context.Context, orgID uuid.UUID) (bool, error)
}

// Cipher encrypts and decrypts with the data key of the project a connection lives in, or of its
// organization when projectID is nil.
type Cipher interface {
	Encrypt(ctx context.Context, orgID uuid.UUID, projectID *string, plain []byte) ([]byte, error)
	Decrypt(ctx context.Context, orgID uuid.UUID, projectID *string, encrypted []byte) ([]byte, error)
}

type AccessDeps struct {
	Store      store.Store
	Permission ConnectPermission
	Plan       Plan
	Cipher     Cipher
}

type Access struct {
	logger *slog.Logger
	deps   *AccessDeps
}

func NewAccess(_ context.Context, logger *slog.Logger, deps *AccessDeps) *Access {
	return &Access{logger: logger, deps: deps}
}

// Connect returns the connection decrypted when the actor may connect with it and it is for one of
// the allowed providers. A connection of another organization reads as missing.
func (a *Access) Connect(ctx context.Context, actor *auth.Identity, allowed []models.App, connectionID uuid.UUID) (*models.Revealed, error) {
	connection, err := a.deps.Store.FindByID(ctx, connectionID)
	if err != nil {
		return nil, err
	}
	if connection == nil || !connection.IsVisibleIn(actor.OrgID) {
		return nil, errutil.NotFound("Could not find App Connection with ID %s", connectionID)
	}

	if err := a.deps.Permission.AssertConnect(ctx, actor, connection.ID(), connection.ProjectID()); err != nil {
		return nil, err
	}

	if !connection.IsFor(allowed) {
		names := make([]string, len(allowed))
		for i, app := range allowed {
			names[i] = app.Name()
		}
		return nil, errutil.BadRequest("%s Connection with ID %s cannot be used to connect to %s",
			connection.App().Name(), connectionID, strings.Join(names, " or "))
	}

	if connection.App().RequiresEnterprisePlan() {
		onPlan, err := a.deps.Plan.HasEnterpriseAppConnections(ctx, actor.OrgID)
		if err != nil {
			return nil, err
		}
		if !onPlan {
			return nil, errutil.BadRequest("Failed to connect app due to plan restriction. Upgrade plan to access enterprise app connections.")
		}
	}

	plain, err := a.deps.Cipher.Decrypt(ctx, connection.OrgID(), connection.ProjectID(), connection.EncryptedCredentials())
	if err != nil {
		return nil, err
	}
	return connection.Reveal(json.RawMessage(plain)), nil
}

// SaveRefreshedCredentials stores credentials a provider refreshed (an OAuth token). A deleted
// connection is a no-op, and with ifCurrentHash set so is one whose credentials changed since they
// were revealed, so a concurrent refresh or rotation is never overwritten.
func (a *Access) SaveRefreshedCredentials(ctx context.Context, connectionID uuid.UUID, credentials any, ifCurrentHash string) error {
	connection, err := a.deps.Store.FindByID(ctx, connectionID)
	if err != nil || connection == nil {
		return err
	}
	if ifCurrentHash != "" && connection.CredentialsHash() != ifCurrentHash {
		return nil
	}
	plain, err := json.Marshal(credentials)
	if err != nil {
		return errutil.InternalServer("Failed to save app connection credentials").WithErrf("appconnproviders.SaveRefreshedCredentials: %w", err)
	}
	encrypted, err := a.deps.Cipher.Encrypt(ctx, connection.OrgID(), connection.ProjectID(), plain)
	if err != nil {
		return err
	}
	var ifCurrent []byte
	if ifCurrentHash != "" {
		ifCurrent = connection.EncryptedCredentials()
	}
	_, err = a.deps.Store.ReplaceCredentials(ctx, connectionID, encrypted, ifCurrent)
	return err
}
