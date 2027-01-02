package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	events "github.com/infisical/api/internal/domain/platform/events/service"
	"github.com/infisical/api/internal/domain/platform/groupexit/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Consumer names are stored on outbox entries: renaming one orphans its in-flight entries.
const (
	PrivilegeCleanupConsumer  = "group-exit-privilege-cleanup"
	ProjectKeyCleanupConsumer = "group-exit-project-key-cleanup"
	AgentVaultCleanupConsumer = "group-exit-agent-vault-cleanup"
)

// GrantCloser revokes the approval grants behind deleted privileges, in the deleting transaction.
type GrantCloser interface {
	CloseDeletedPrivilegeGrants(ctx context.Context, tx *pgtx.Tx, grantIDs []uuid.UUID) error
}

type Deps struct {
	Store  store.Store
	Tx     pgtx.Runner[store.Store]
	Grants GrantCloser
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// Consumers are the cleanups this package owns.
// TODO(port): alerting, pam — the alert recipient and PAM session group exit consumers.
func (s *Service) Consumers() []events.Consumer {
	return []events.Consumer{
		NewConsumer(PrivilegeCleanupConsumer, s.logger, s.CleanupPrivileges),
		NewConsumer(ProjectKeyCleanupConsumer, s.logger, s.CleanupProjectKeys),
		NewConsumer(AgentVaultCleanupConsumer, s.logger, s.CleanupAgentVaultValues),
	}
}

// withOrgAccessLocks runs work in a short transaction that first takes the actors' org-access locks. A deleted
// org has nothing left to clean.
func (s *Service) withOrgAccessLocks(ctx context.Context, orgID uuid.UUID, actorIDs []uuid.UUID, work func(context.Context, store.Store, *pgtx.Tx) error) error {
	rootOrgID, err := s.deps.Store.FindRootOrgID(ctx, orgID)
	if err != nil || rootOrgID == nil {
		return err
	}
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		if err := st.LockOrgAccess(ctx, *rootOrgID, actorIDs); err != nil {
			return err
		}
		return work(ctx, st, tx)
	})
}

// CleanupPrivileges reaps additional privileges in the org's projects the actors no longer reach. They are keyed on
// actor and project, not on a membership, so they would come back if the member were ever added again.
func (s *Service) CleanupPrivileges(ctx context.Context, orgID uuid.UUID, actors Actors) error {
	return s.withOrgAccessLocks(ctx, orgID, actors.All(), func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		grantIDs, err := st.DeleteUnreachablePrivileges(ctx, orgID, actors.UserIDs, actors.IdentityIDs)
		if err != nil {
			return err
		}
		return s.deps.Grants.CloseDeletedPrivilegeGrants(ctx, tx, grantIDs)
	})
}

// CleanupProjectKeys deletes legacy E2EE project keys: a member keeps one only while they reach the project.
func (s *Service) CleanupProjectKeys(ctx context.Context, orgID uuid.UUID, actors Actors) error {
	if len(actors.UserIDs) == 0 {
		return nil
	}
	return s.withOrgAccessLocks(ctx, orgID, actors.UserIDs, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		return st.DeleteUnreachableProjectKeys(ctx, orgID, actors.UserIDs)
	})
}

// CleanupAgentVaultValues keeps the values of members who still hold the service through some grant.
func (s *Service) CleanupAgentVaultValues(ctx context.Context, orgID uuid.UUID, actors Actors) error {
	return s.withOrgAccessLocks(ctx, orgID, actors.All(), func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		return st.ClearAgentVaultPersonalValues(ctx, orgID, actors.UserIDs, actors.IdentityIDs)
	})
}
