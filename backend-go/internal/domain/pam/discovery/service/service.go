// Package service implements PAM discovery: the sources that scan an environment for accounts, their runs, and
// the accounts they stage for import.
// Spec: backend/src/ee/services/pam-discovery/pam-discovery-source-service.ts.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Permission resolves the actor's membership of the PAM project.
type Permission interface {
	// IsProductAdmin fails when the actor is not a member of the project.
	IsProductAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error)
}

// CredentialAccount is a PAM account a source authenticates with. AuthMethod is read from its decrypted
// credentials for the SSH, Postgres and SQL Server types, and empty otherwise.
type CredentialAccount struct {
	ID          uuid.UUID
	Name        string
	AccountType string
	FolderID    *string
	AuthMethod  string
}

const (
	accountTypeSSH      = "ssh"
	accountTypePostgres = "postgres"
	accountTypeMsSQL    = "mssql"
	authMethodPassword  = "password"
	authMethodAWSIAM    = "aws-iam"
	authMethodSQLLogin  = "sql-login"
)

// CredentialAccounts reads PAM accounts.
type CredentialAccounts interface {
	// FindCredentialAccount returns nil when the account does not exist in the project.
	FindCredentialAccount(ctx context.Context, projectID string, id uuid.UUID) (*CredentialAccount, error)
}

// AccountAction is a PAM resource permission action on an account.
type AccountAction string

const (
	ActionLaunchSessions  AccountAction = "launch-sessions"
	ActionViewCredentials AccountAction = "view-credentials"
)

// AccountAccess checks the actor's resource permissions on an account.
type AccountAccess interface {
	AssertAccountAction(ctx context.Context, actor *auth.Identity, projectID string, account *CredentialAccount, action AccountAction) error
}

// Gateways checks that the actor may attach a gateway or gateway pool; previousGatewayID is the source's current one.
type Gateways interface {
	ValidateAttachment(ctx context.Context, actor *auth.Identity, gatewayID, gatewayPoolID, previousGatewayID *uuid.UUID) error
}

// Limits enforces the plan's cap on discovery sources across the organization tree.
type Limits interface {
	AssertDiscoverySourcesWithin(ctx context.Context, actor *auth.Identity) error
}

type Deps struct {
	Store      store.Store
	Permission Permission
	Accounts   CredentialAccounts
	Access     AccountAccess
	Gateways   Gateways
	Limits     Limits
	Scan       ScanDeps
}

// CreateInput is a new source; Configuration is the raw request value, validated for DiscoveryType.
type CreateInput struct {
	DiscoveryType       models.Type
	Name                string
	CredentialAccountID uuid.UUID
	GatewayID           *uuid.UUID
	GatewayPoolID       *uuid.UUID
	Schedule            models.Schedule
	Configuration       json.RawMessage
}

// UpdateInput lists the fields to change; nil fields keep their value.
type UpdateInput struct {
	Name                *string
	CredentialAccountID *uuid.UUID
	Gateway             *models.GatewayChange
	GatewayPool         *models.GatewayChange
	Schedule            *models.Schedule
	Configuration       json.RawMessage
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

// SourceStatus is a source with the outcome of its most recent run.
type SourceStatus struct {
	Source        *models.Source
	LastRunStatus *models.RunStatus
	LastRunError  *string
}

// DiscoveredAccount is a staged account with what runs as it.
type DiscoveredAccount struct {
	models.StagedAccount
	Dependencies []models.Dependency
}

func (s *Service) verifyAdmin(ctx context.Context, actor *auth.Identity, projectID string) error {
	admin, err := s.deps.Permission.IsProductAdmin(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if !admin {
		return errutil.Forbidden("Discovery requires the PAM product Admin role")
	}
	return nil
}

func sourceNotFound(id uuid.UUID) error {
	return errutil.NotFound("Discovery source with ID '%s' not found", id)
}

// findSource loads a source the request addresses; discoveryType is nil on routes shared by every type.
func (s *Service) findSource(ctx context.Context, projectID string, id uuid.UUID, discoveryType *models.Type) (*models.Source, error) {
	src, err := s.deps.Store.FindSource(ctx, id)
	if err != nil {
		return nil, err
	}
	if src == nil || !src.IsAddressedBy(projectID, discoveryType) {
		return nil, sourceNotFound(id)
	}
	return src, nil
}

func (s *Service) withLastRun(ctx context.Context, sources []*models.Source) ([]SourceStatus, error) {
	ids := make([]uuid.UUID, 0, len(sources))
	for _, src := range sources {
		ids = append(ids, src.ID())
	}
	latest, err := s.deps.Store.LatestRuns(ctx, ids)
	if err != nil {
		return nil, err
	}
	out := make([]SourceStatus, 0, len(sources))
	for _, src := range sources {
		status := SourceStatus{Source: src}
		if run, ok := latest[src.ID()]; ok {
			runStatus := run.Status
			status.LastRunStatus, status.LastRunError = &runStatus, run.ErrorMessage
		}
		out = append(out, status)
	}
	return out, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID, search string) ([]SourceStatus, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	sources, err := s.deps.Store.ListSources(ctx, projectID, search)
	if err != nil {
		return nil, err
	}
	return s.withLastRun(ctx, sources)
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, id uuid.UUID) (*SourceStatus, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	src, err := s.findSource(ctx, projectID, id, &discoveryType)
	if err != nil {
		return nil, err
	}
	withRun, err := s.withLastRun(ctx, []*models.Source{src})
	if err != nil {
		return nil, err
	}
	return &withRun[0], nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, id uuid.UUID) (*models.Source, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if _, err := s.findSource(ctx, projectID, id, &discoveryType); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.DeleteSource(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, sourceNotFound(id)
	}
	return deleted, nil
}

// Create validates the gateway, configuration and credential accounts, then stores the source.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, projectID string, in *CreateInput) (*models.Source, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if in.DiscoveryType.CredentialAccountType() == "" {
		return nil, fmt.Errorf("discovery type '%s' is not supported", in.DiscoveryType)
	}
	if err := s.deps.Limits.AssertDiscoverySourcesWithin(ctx, actor); err != nil {
		return nil, err
	}
	if in.GatewayID == nil && in.GatewayPoolID == nil {
		return nil, errutil.BadRequest("A gateway or gateway pool is required")
	}
	if err := s.deps.Gateways.ValidateAttachment(ctx, actor, in.GatewayID, in.GatewayPoolID, nil); err != nil {
		return nil, err
	}
	config, err := models.ParseConfiguration(in.DiscoveryType, in.Configuration)
	if err != nil {
		return nil, err
	}
	if err := s.resolveCredentialAccounts(ctx, actor, projectID, in.DiscoveryType, config.CredentialAccountIDs(in.CredentialAccountID)); err != nil {
		return nil, err
	}
	created, err := s.deps.Store.CreateSource(ctx, models.NewSource(models.NewSourceInput{
		ProjectID: projectID, Name: in.Name, DiscoveryType: in.DiscoveryType, CredentialAccountID: in.CredentialAccountID,
		GatewayID: in.GatewayID, GatewayPoolID: in.GatewayPoolID, Schedule: in.Schedule, Configuration: config,
	}))
	if err != nil {
		return nil, writeError(err, in.Name)
	}
	return created, nil
}

// Update re-validates whatever the changes touch, then stores them.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, id uuid.UUID, in *UpdateInput) (*models.Source, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	src, err := s.findSource(ctx, projectID, id, &discoveryType)
	if err != nil {
		return nil, err
	}
	changes := models.SourceChanges{
		Name: in.Name, CredentialAccountID: in.CredentialAccountID, Gateway: in.Gateway, GatewayPool: in.GatewayPool,
		Schedule: in.Schedule,
	}
	if changes.TouchesGateway() {
		var gatewayID, poolID *uuid.UUID
		if in.Gateway != nil {
			gatewayID = in.Gateway.ID
		}
		if in.GatewayPool != nil {
			poolID = in.GatewayPool.ID
		}
		if err := s.deps.Gateways.ValidateAttachment(ctx, actor, gatewayID, poolID, src.GatewayID()); err != nil {
			return nil, err
		}
	}
	config := src.Configuration()
	if in.Configuration != nil {
		parsed, err := models.ParseConfiguration(discoveryType, in.Configuration)
		if err != nil {
			return nil, err
		}
		config, changes.Configuration = parsed, &parsed
	}
	if changes.TouchesCredentials() {
		primary := src.CredentialAccountID()
		if in.CredentialAccountID != nil {
			primary = *in.CredentialAccountID
		}
		if err := s.resolveCredentialAccounts(ctx, actor, projectID, discoveryType, config.CredentialAccountIDs(primary)); err != nil {
			return nil, err
		}
	}
	updated, err := s.deps.Store.UpdateSource(ctx, src.Apply(changes))
	if err != nil {
		name := src.Name()
		if in.Name != nil {
			name = *in.Name
		}
		return nil, writeError(err, name)
	}
	if updated == nil {
		return nil, sourceNotFound(id)
	}
	return updated, nil
}

func writeError(err error, name string) error {
	switch {
	case errors.Is(err, store.ErrDuplicateName):
		return errutil.BadRequest("A discovery source named \"%s\" already exists", name)
	case errors.Is(err, store.ErrMissingReference):
		return errutil.BadRequest("Invalid reference: the specified gateway, pool, or account does not exist")
	}
	return err
}

// resolveCredentialAccounts checks every account a source scans with, in order, stopping at the first refusal.
func (s *Service) resolveCredentialAccounts(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, ids []uuid.UUID) error {
	for _, id := range ids {
		if err := s.resolveCredentialAccount(ctx, actor, projectID, discoveryType, id); err != nil {
			return err
		}
	}
	return nil
}

// resolveCredentialAccount checks one credential account. Discovery sends a password account's secret to every
// scanned host, so using one also needs permission to view that secret.
func (s *Service) resolveCredentialAccount(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, id uuid.UUID) error {
	account, err := s.deps.Accounts.FindCredentialAccount(ctx, projectID, id)
	if err != nil {
		return err
	}
	if account == nil {
		return errutil.NotFound("Credential account with ID '%s' not found", id)
	}
	if err := s.deps.Access.AssertAccountAction(ctx, actor, projectID, account, ActionLaunchSessions); err != nil {
		return err
	}
	expected := discoveryType.CredentialAccountType()
	if account.AccountType != expected {
		return errutil.BadRequest("Credential account must be of type '%s'", expected)
	}
	sendsPassword := false
	switch account.AccountType {
	case accountTypePostgres:
		if account.AuthMethod == authMethodAWSIAM {
			return errutil.BadRequest("PostgreSQL account '%s' uses AWS IAM authentication, which cannot scan. Its login token is minted for one host, port, and user, so it cannot be reused across the instances a source scans. Select an account that authenticates with a password.", account.Name)
		}
		sendsPassword = true
	case accountTypeMsSQL:
		if account.AuthMethod != authMethodSQLLogin {
			return errutil.BadRequest("SQL Server account '%s' uses Windows authentication, which cannot scan. Select an account that uses SQL Server authentication.", account.Name)
		}
		sendsPassword = true
	case accountTypeSSH:
		sendsPassword = account.AuthMethod == authMethodPassword
	}
	if sendsPassword {
		return s.deps.Access.AssertAccountAction(ctx, actor, projectID, account, ActionViewCredentials)
	}
	return nil
}

// TriggerScan validates the request like the TS service, then refuses: the scan worker is not ported, so
// enqueuing a job nothing runs would report a scan that never happens.
func (s *Service) TriggerScan(ctx context.Context, actor *auth.Identity, projectID string, discoveryType models.Type, id uuid.UUID) error {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return err
	}
	if _, err := s.findSource(ctx, projectID, id, &discoveryType); err != nil {
		return err
	}
	running, err := s.deps.Store.HasRunningRun(ctx, id)
	if err != nil {
		return err
	}
	if running {
		return errutil.BadRequest("A scan is already in progress for this source")
	}
	if err := s.canScan(discoveryType); err != nil {
		return err
	}
	return s.deps.Scan.Jobs.EnqueueScan(ctx, id, models.TriggerManual)
}

func (s *Service) ListRuns(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, offset, limit int) ([]models.Run, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	if _, err := s.findSource(ctx, projectID, id, nil); err != nil {
		return nil, err
	}
	return s.deps.Store.ListRuns(ctx, id, offset, limit)
}

func (s *Service) ListDiscovered(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, page models.Page) ([]DiscoveredAccount, int, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, 0, err
	}
	if _, err := s.findSource(ctx, projectID, id, nil); err != nil {
		return nil, 0, err
	}
	staged, total, err := s.deps.Store.ListStaged(ctx, id, page)
	if err != nil {
		return nil, 0, err
	}
	ids := make([]uuid.UUID, 0, len(staged))
	for _, a := range staged {
		ids = append(ids, a.ID)
	}
	deps, err := s.deps.Store.DependenciesOf(ctx, ids)
	if err != nil {
		return nil, 0, err
	}
	byAccount := map[uuid.UUID][]models.Dependency{}
	for _, d := range deps {
		byAccount[d.DiscoveredAccountID] = append(byAccount[d.DiscoveredAccountID], d)
	}
	accounts := make([]DiscoveredAccount, 0, len(staged))
	for _, a := range staged {
		accounts = append(accounts, DiscoveredAccount{StagedAccount: a, Dependencies: byAccount[a.ID]})
	}
	return accounts, total, nil
}

func (s *Service) ListStale(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID, page models.Page) ([]models.StaleAccount, int, error) {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return nil, 0, err
	}
	if _, err := s.findSource(ctx, projectID, id, nil); err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListStale(ctx, id, page)
}

// Import is not ported yet: it creates PAM accounts through the accounts domain and may rotate their passwords.
func (s *Service) Import(ctx context.Context, actor *auth.Identity, projectID string, id uuid.UUID) error {
	if err := s.verifyAdmin(ctx, actor, projectID); err != nil {
		return err
	}
	if _, err := s.findSource(ctx, projectID, id, nil); err != nil {
		return err
	}
	return errutil.NotImplemented("Importing discovered PAM accounts is not supported yet")
}
