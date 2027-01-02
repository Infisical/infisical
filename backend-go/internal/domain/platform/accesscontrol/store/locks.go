package store

import (
	"context"
	"sort"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OrgAccessLockEscalationThreshold is the number of actors past which the tenant lock is taken exclusively
// instead of one lock per actor. Each lock uses a slot in Postgres's shared lock table (about 6,400 by
// default), and a big SCIM sync would fill it for the whole instance.
const OrgAccessLockEscalationThreshold = 500

// LockScope names the kind of scope a last-admin guard protects.
type LockScope string

const (
	LockScopeOrg      LockScope = "org"
	LockScopeProject  LockScope = "project"
	LockScopeResource LockScope = "resource"
)

// Locks are the advisory locks membership writes serialize on. They only mean something inside a
// transaction, which releases them.
type Locks interface {
	// LastAdmin is taken before counting a scope's role holders, so two removals cannot both pass the count.
	LastAdmin(ctx context.Context, scope LockScope, scopeID string) error
	// OrgAccess takes the tenant (root org) lock and then each actor's lock in sorted order.
	OrgAccess(ctx context.Context, rootOrgID uuid.UUID, actorIDs []uuid.UUID) error
}

// AdvisoryLockKey hashes a lock name the way the TypeScript backend does (pgAdvisoryLockHashText). The keys
// are frozen: pods of the TypeScript backend take the same ones, so a different hash would let both sides
// pass the same check at once.
func AdvisoryLockKey(name string) int32 {
	var hash uint32
	for _, b := range []byte(name) {
		hash = ((hash << 5) + hash) ^ uint32(b)
	}
	signed := int64(int32(hash))
	if signed < 0 {
		signed = -signed
	}
	return int32(signed % (1 << 31))
}

func LastAdminLockKey(scope LockScope, scopeID string) int32 {
	return AdvisoryLockKey("last-admin-guard:" + string(scope) + ":" + scopeID)
}

func OrgAccessActorLockKey(actorID uuid.UUID) int32 {
	return AdvisoryLockKey("org-access-reconcile:" + actorID.String())
}

func OrgAccessScopeLockKey(rootOrgID uuid.UUID) int32 {
	return AdvisoryLockKey("org-access-reconcile-scope:" + rootOrgID.String())
}

type locksPostgres struct {
	conn pgtx.Conn
}

// NewLocksPostgres takes the locks on the connection's transaction.
func NewLocksPostgres(conn pgtx.Conn) Locks { return &locksPostgres{conn: conn} }

func (l *locksPostgres) LastAdmin(ctx context.Context, scope LockScope, scopeID string) error {
	if _, err := l.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock($1::int)`, LastAdminLockKey(scope, scopeID)); err != nil {
		return errutil.DatabaseErr("LockLastAdminGuard").WithErr(err)
	}
	return nil
}

func (l *locksPostgres) OrgAccess(ctx context.Context, rootOrgID uuid.UUID, actorIDs []uuid.UUID) error {
	// uuid.String is lower case, so two spellings of one uuid cannot take two locks.
	names := make([]string, 0, len(actorIDs))
	seen := make(map[uuid.UUID]bool, len(actorIDs))
	for _, id := range actorIDs {
		if !seen[id] {
			seen[id] = true
			names = append(names, strings.ToLower(id.String()))
		}
	}
	if len(names) == 0 {
		return nil
	}
	sort.Strings(names)
	actorKeys := make([]int32, len(names))
	for i, name := range names {
		actorKeys[i] = AdvisoryLockKey("org-access-reconcile:" + name)
	}
	scopeKey := OrgAccessScopeLockKey(rootOrgID)
	writer := l.conn.Writer()
	if len(actorKeys) > OrgAccessLockEscalationThreshold {
		if _, err := writer.Exec(ctx, `SELECT pg_advisory_xact_lock($1::int)`, scopeKey); err != nil {
			return errutil.DatabaseErr("LockActorsForOrgAccess").WithErr(err)
		}
		return nil
	}
	if _, err := writer.Exec(ctx, `SELECT pg_advisory_xact_lock_shared($1::int)`, scopeKey); err != nil {
		return errutil.DatabaseErr("LockActorsForOrgAccess").WithErr(err)
	}
	if _, err := writer.Exec(ctx, `SELECT pg_advisory_xact_lock(k) FROM unnest($1::int[]) AS k`, actorKeys); err != nil {
		return errutil.DatabaseErr("LockActorsForOrgAccess").WithErr(err)
	}
	return nil
}
