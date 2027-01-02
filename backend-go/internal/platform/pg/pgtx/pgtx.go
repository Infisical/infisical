// Package pgtx is how a service decides a transaction: Run opens one (or joins the one given to
// Within) and hands the work a set of stores bound to it.
package pgtx

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/pg"
)

// Conn is what a store queries through. Outside a transaction reads go to a replica and writes to
// the primary; inside one, both are the transaction.
type Conn struct {
	reader pg.Querier
	writer pg.Querier
	inTx   bool
}

// PoolConn is the connection for stores used outside a transaction.
func PoolConn(db pg.DB) Conn { return Conn{reader: db.Replica(), writer: db.Primary(), inTx: false} }

// ReadFrom chooses where a read outside a transaction runs.
type ReadFrom int

const (
	// Replica may lag behind a write just made.
	Replica ReadFrom = iota
	// Primary sees every committed write.
	Primary
)

// Reader returns the connection for a fetch. Inside a transaction the choice changes nothing.
func (c Conn) Reader(from ReadFrom) pg.Querier {
	if c.inTx || from == Primary {
		return c.writer
	}
	return c.reader
}

// Writer returns the connection for writes and lock-taking reads: always the primary.
func (c Conn) Writer() pg.Querier { return c.writer }

// Tx is a token for a running transaction. It is not a database handle: only stores query, through
// the Conn they were built with.
type Tx struct {
	conn        Conn
	afterCommit []func(ctx context.Context)
}

// AfterCommit runs fn once the transaction commits, and never if it rolls back. Use it for process
// state, caches and calls to other domains that must follow the write.
func (t *Tx) AfterCommit(fn func(ctx context.Context)) { t.afterCommit = append(t.afterCommit, fn) }

// Runner runs work in a transaction with stores S bound to it.
type Runner[S any] interface {
	// Run opens a transaction, or joins the one given to Within. It commits when work returns nil
	// and rolls back otherwise.
	Run(ctx context.Context, work func(ctx context.Context, stores S, tx *Tx) error) error
	// Within returns a runner whose Run joins tx instead of opening a transaction.
	Within(tx *Tx) Runner[S]
}

type pgRunner[S any] struct {
	db     pg.DB
	build  func(Conn) S
	parent *Tx
}

// NewRunner returns a Runner on db. build makes the stores bundle for one transaction.
func NewRunner[S any](db pg.DB, build func(Conn) S) Runner[S] {
	return &pgRunner[S]{db: db, build: build, parent: nil}
}

func (r *pgRunner[S]) Within(tx *Tx) Runner[S] {
	return &pgRunner[S]{db: r.db, build: r.build, parent: tx}
}

func (r *pgRunner[S]) Run(ctx context.Context, work func(ctx context.Context, stores S, tx *Tx) error) (err error) {
	if r.parent != nil {
		return work(ctx, r.build(r.parent.conn), r.parent)
	}

	pgxTx, err := r.db.Primary().Begin(ctx)
	if err != nil {
		return fmt.Errorf("pgtx: begin: %w", err)
	}
	tx := &Tx{conn: Conn{reader: pgxTx, writer: pgxTx, inTx: true}, afterCommit: nil}

	defer func() {
		if p := recover(); p != nil {
			_ = pgxTx.Rollback(context.WithoutCancel(ctx))
			panic(p)
		}
	}()

	if err := work(ctx, r.build(tx.conn), tx); err != nil {
		if rbErr := pgxTx.Rollback(context.WithoutCancel(ctx)); rbErr != nil && !errors.Is(rbErr, pgx.ErrTxClosed) {
			return errors.Join(err, fmt.Errorf("pgtx: rollback: %w", rbErr))
		}
		return err
	}
	if err := pgxTx.Commit(ctx); err != nil {
		return fmt.Errorf("pgtx: commit: %w", err)
	}
	for _, fn := range tx.afterCommit {
		fn(ctx)
	}
	return nil
}

type inMemoryRunner[S any] struct {
	stores   S
	snapshot func() (restore func())
	parent   *Tx
}

// NewInMemoryRunner returns a Runner for unit tests over in-memory stores. snapshot captures the
// stores' state and returns a function that puts it back, which Run calls when work fails, so a
// failed use case leaves the fakes unchanged like a rollback would.
func NewInMemoryRunner[S any](stores S, snapshot func() (restore func())) Runner[S] {
	return &inMemoryRunner[S]{stores: stores, snapshot: snapshot, parent: nil}
}

func (r *inMemoryRunner[S]) Within(tx *Tx) Runner[S] {
	return &inMemoryRunner[S]{stores: r.stores, snapshot: r.snapshot, parent: tx}
}

func (r *inMemoryRunner[S]) Run(ctx context.Context, work func(ctx context.Context, stores S, tx *Tx) error) error {
	if r.parent != nil {
		return work(ctx, r.stores, r.parent)
	}
	restore := r.snapshot()
	tx := &Tx{conn: Conn{reader: nil, writer: nil, inTx: true}, afterCommit: nil}

	defer func() {
		if p := recover(); p != nil {
			restore()
			panic(p)
		}
	}()

	if err := work(ctx, r.stores, tx); err != nil {
		restore()
		return err
	}
	for _, fn := range tx.afterCommit {
		fn(ctx)
	}
	return nil
}
