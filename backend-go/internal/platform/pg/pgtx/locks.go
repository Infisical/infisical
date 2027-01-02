package pgtx

import (
	"context"
	"errors"
	"fmt"
)

// ErrLockOutsideTx is returned by Lock on a connection that is not a transaction: the lock would be
// released as soon as the statement ended.
var ErrLockOutsideTx = errors.New("pgtx: a store lock needs a transaction")

// Lock blocks until this transaction holds the advisory lock named key, and keeps it until the
// transaction ends. The key is hashed with hashtextextended, as the TypeScript store locks do, so
// both backends serialise on the same lock. Under NewInMemoryRunner it does nothing.
func (c Conn) Lock(ctx context.Context, key string) error {
	if !c.inTx {
		return ErrLockOutsideTx
	}
	if c.writer == nil {
		return nil
	}
	if _, err := c.writer.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, key); err != nil {
		return fmt.Errorf("pgtx: lock %q: %w", key, err)
	}
	return nil
}

// LockID blocks until this transaction holds the advisory lock with a numeric id, the form the
// legacy TypeScript services use (see the PgLock ids in the keystore package).
func (c Conn) LockID(ctx context.Context, id int64) error {
	if !c.inTx {
		return ErrLockOutsideTx
	}
	if c.writer == nil {
		return nil
	}
	if _, err := c.writer.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, id); err != nil {
		return fmt.Errorf("pgtx: lock %d: %w", id, err)
	}
	return nil
}
