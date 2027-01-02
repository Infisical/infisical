package service

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// This file is how other domains use connections: they hold a connection ID and ask here, and
// never read or decrypt the app_connections table themselves.

// FindSummary returns a connection without its sealed credentials, nil when it does not exist.
func (s *Service) FindSummary(ctx context.Context, connectionID uuid.UUID, from pgtx.ReadFrom) (*models.Summary, error) {
	connection, err := s.deps.Store.FindByID(ctx, connectionID, from)
	if err != nil || connection == nil {
		return nil, err
	}
	summary := models.Summarize(connection)
	return &summary, nil
}

func (s *Service) FindSummaries(ctx context.Context, connectionIDs []uuid.UUID, filter store.Filter) ([]models.Summary, error) {
	connections, err := s.deps.Store.FindByIDs(ctx, connectionIDs, filter)
	if err != nil {
		return nil, err
	}
	summaries := make([]models.Summary, len(connections))
	for i, connection := range connections {
		summaries[i] = models.Summarize(connection)
	}
	return summaries, nil
}

// Reveal decrypts a connection for a caller that already decided the use is allowed (a queue
// job, a sync). It returns nil when the connection does not exist.
func (s *Service) Reveal(ctx context.Context, connectionID uuid.UUID, from pgtx.ReadFrom) (*models.Revealed, error) {
	connection, err := s.deps.Store.FindByID(ctx, connectionID, from)
	if err != nil || connection == nil {
		return nil, err
	}
	return s.reveal(ctx, connection)
}

func (s *Service) RevealMany(ctx context.Context, connectionIDs []uuid.UUID, filter store.Filter) ([]*models.Revealed, error) {
	connections, err := s.deps.Store.FindByIDs(ctx, connectionIDs, filter)
	if err != nil {
		return nil, err
	}
	revealed := make([]*models.Revealed, len(connections))
	for i, connection := range connections {
		if revealed[i], err = s.reveal(ctx, connection); err != nil {
			return nil, err
		}
	}
	return revealed, nil
}

// SaveRefreshedCredentials stores credentials a provider client refreshed (a new OAuth token).
// With ifCurrentHash, it only writes while the connection still holds the credentials the caller
// read, so a slow refresh cannot overwrite a newer one. A missing connection is not an error.
func (s *Service) SaveRefreshedCredentials(ctx context.Context, connectionID uuid.UUID, credentials models.Credentials, ifCurrentHash string) error {
	// The primary: the compare below must see the latest credentials.
	connection, err := s.deps.Store.FindByID(ctx, connectionID, pgtx.Primary)
	if err != nil || connection == nil {
		return err
	}
	read := connection.EncryptedCredentials()
	if ifCurrentHash != "" && hashEncryptedCredentials(read) != ifCurrentHash {
		return nil
	}
	encrypted, err := s.encryptJSON(ctx, connection.Scope(), credentials)
	if err != nil {
		return err
	}
	connection.ReplaceCredentials(encrypted)
	var ifCredentials []byte
	if ifCurrentHash != "" {
		ifCredentials = read
	}
	_, err = s.deps.Store.Save(ctx, connection, ifCredentials)
	return err
}

func (s *Service) ListByGateway(ctx context.Context, target store.GatewayTarget) ([]models.GatewayConnection, error) {
	return s.deps.Store.ListByGateway(ctx, target)
}

func (s *Service) CountByGateway(ctx context.Context, target store.GatewayTarget) (int, error) {
	return s.deps.Store.CountByGateway(ctx, target)
}

// LockExistingForKeyShare locks the connections that exist among ids inside the caller's
// transaction, so they cannot be deleted before it commits, and returns their IDs.
func (s *Service) LockExistingForKeyShare(ctx context.Context, tx *pgtx.Tx, ids []uuid.UUID) ([]uuid.UUID, error) {
	var locked []uuid.UUID
	err := s.deps.Tx.Within(tx).Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		locked, err = st.Connections.LockExistingForKeyShare(ctx, ids)
		return err
	})
	return locked, err
}

// Connect is the gate for using a connection on behalf of an actor: the actor needs the connect
// permission on it and the connection must be for one of the providers the caller accepts.
func (s *Service) Connect(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, providers ...models.Provider) (*models.Revealed, error) {
	connection, err := s.getVisible(ctx, actor, connectionID, "")
	if err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, ActionConnect, connection, nil); err != nil {
		return nil, err
	}
	allowed := false
	names := make([]string, len(providers))
	for i, provider := range providers {
		names[i] = provider.Name()
		allowed = allowed || provider == connection.Provider()
	}
	if !allowed {
		return nil, errutil.BadRequest("%s Connection with ID %s cannot be used to connect to %s", connection.Provider().Name(), connectionID, strings.Join(names, " or "))
	}
	if err := s.enterpriseAppCheck(ctx, connection.Provider(), actor.OrgID,
		"Failed to connect app due to plan restriction. Upgrade plan to access enterprise app connections."); err != nil {
		return nil, err
	}
	var projectType models.ProjectType
	if connection.ProjectID() != "" {
		if projectType, _, err = s.deps.Projects.FindProjectType(ctx, connection.ProjectID()); err != nil {
			return nil, err
		}
	}
	revealed, err := s.reveal(ctx, connection)
	if err != nil {
		return nil, err
	}
	revealed.ProjectType = projectType
	return revealed, nil
}

// ConnectForProject is Connect for a resource that lives in a project: a project connection can
// only be used by its own project.
func (s *Service) ConnectForProject(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectID string, providers ...models.Provider) (*models.Revealed, error) {
	connection, err := s.Connect(ctx, actor, connectionID, providers...)
	if err != nil {
		return nil, err
	}
	if connection.ProjectID != "" && connection.ProjectID != projectID {
		return nil, errutil.BadRequest(`You cannot connect project App Connection with ID "%s" from project with ID "%s" to project with ID "%s"`, connection.ID, connection.ProjectID, projectID)
	}
	return connection, nil
}

// AssertProviderOnPlan refuses with the caller's message when the provider needs a plan the org lacks.
func (s *Service) AssertProviderOnPlan(ctx context.Context, provider models.Provider, orgID uuid.UUID, refusal string) error {
	return s.enterpriseAppCheck(ctx, provider, orgID, refusal)
}

// ListAvailable returns the connections of a provider the actor may connect with: the
// organization's, plus the project's when projectID is set.
func (s *Service) ListAvailable(ctx context.Context, actor *auth.Identity, provider models.Provider, projectID string) ([]models.Summary, error) {
	orgPermission, err := s.deps.Permission.Org(ctx, actor, actor.OrgID)
	if err != nil {
		return nil, err
	}
	var available []models.Summary
	keep := func(connections []*models.AppConnection, checker Checker) {
		for _, connection := range connections {
			if checker.Can(ActionConnect, connection.ID().String()) {
				available = append(available, models.Summarize(connection))
			}
		}
	}

	var projectConnections []*models.AppConnection
	var projectPermission Checker
	if projectID != "" {
		if _, found, err := s.deps.Projects.FindProjectType(ctx, projectID); err != nil {
			return nil, err
		} else if !found {
			return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
		}
		if projectPermission, err = s.deps.Permission.Project(ctx, actor, projectID); err != nil {
			return nil, err
		}
		if err := projectPermission.Assert(ActionConnect, ""); err != nil {
			return nil, err
		}
		if projectConnections, err = s.deps.Store.ListByProvider(ctx, provider, store.ListScope{ProjectID: projectID}); err != nil {
			return nil, err
		}
	}
	orgConnections, err := s.deps.Store.ListByProvider(ctx, provider, store.ListScope{OrgID: actor.OrgID})
	if err != nil {
		return nil, err
	}
	keep(orgConnections, orgPermission)
	if projectPermission != nil {
		keep(projectConnections, projectPermission)
	}
	sort.SliceStable(available, func(i, j int) bool {
		return strings.ToLower(available[i].Name) < strings.ToLower(available[j].Name)
	})
	return available, nil
}

// Job slots cap how many jobs run against one connection at once. With a target host the cap is
// per host, with a higher one across every host the connection reaches.
const (
	jobSlotsPerHost       = 3
	jobSlotsPerConnection = 15
	jobSlotTTL            = 15 * time.Minute
)

// JobSlots is the counter store behind job slots. Only a claimed slot refreshes its key's expiry,
// so a counter left by a worker that died ages out.
type JobSlots interface {
	// IncrementIfUnderLimit returns false when the key already holds limit.
	IncrementIfUnderLimit(ctx context.Context, key string, limit int64, expiry time.Duration) (bool, error)
	DecrementOrDelete(ctx context.Context, key string) error
}

// jobSlotKey is the key the TS backend counts on, so both count together during a rolling deploy.
func jobSlotKey(connectionID uuid.UUID, targetHost string) string {
	key := "app-connection-concurrency-" + connectionID.String()
	if targetHost != "" {
		key += "-" + strings.ToLower(targetHost)
	}
	return key
}

func (s *Service) TryClaimJobSlot(ctx context.Context, connectionID uuid.UUID, targetHost string) (bool, error) {
	slots := s.deps.JobSlots
	connectionKey := jobSlotKey(connectionID, "")
	if targetHost == "" {
		return slots.IncrementIfUnderLimit(ctx, connectionKey, jobSlotsPerHost, jobSlotTTL)
	}
	if claimed, err := slots.IncrementIfUnderLimit(ctx, connectionKey, jobSlotsPerConnection, jobSlotTTL); err != nil || !claimed {
		return false, err
	}
	claimed, err := slots.IncrementIfUnderLimit(ctx, jobSlotKey(connectionID, targetHost), jobSlotsPerHost, jobSlotTTL)
	if err != nil || claimed {
		return claimed, err
	}
	return false, slots.DecrementOrDelete(ctx, connectionKey)
}

func (s *Service) ReleaseJobSlot(ctx context.Context, connectionID uuid.UUID, targetHost string) error {
	if err := s.deps.JobSlots.DecrementOrDelete(ctx, jobSlotKey(connectionID, targetHost)); err != nil {
		return err
	}
	if targetHost == "" {
		return nil
	}
	return s.deps.JobSlots.DecrementOrDelete(ctx, jobSlotKey(connectionID, ""))
}

// ProviderDeps is what provider code uses to reach a connection's external system.
func (s *Service) ProviderDeps() *registry.Deps { return s.deps.Providers }
