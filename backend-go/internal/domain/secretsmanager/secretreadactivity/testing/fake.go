// Package secretreadactivitytest holds the in-memory store and the store contract for secret
// read activity.
package secretreadactivitytest

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/store"
)

type monthKey struct {
	key   string
	month time.Time
}

// Fake is an in-memory store.Store. A read lands only in a month that has a partition, like Postgres.
type Fake struct {
	mu         sync.Mutex
	rows       map[monthKey]models.LastRead
	partitions map[time.Time]bool
}

var _ store.Store = (*Fake)(nil)

// NewFake returns an empty store with partitions for the current month and the three after it,
// as the migration and the prune job keep them.
func NewFake() *Fake {
	f := &Fake{rows: map[monthKey]models.LastRead{}, partitions: map[time.Time]bool{}}
	for offset := range 4 {
		f.partitions[models.MonthStart(time.Now(), offset)] = true
	}
	return f
}

func (f *Fake) UpsertLastReads(_ context.Context, reads []models.LastRead) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	latest := models.LatestPerKey(reads)
	for _, read := range latest {
		if !f.partitions[models.MonthStart(read.LastReadAt, 0)] {
			return fmt.Errorf("no partition of secret_read_activity found for row at %s", read.LastReadAt)
		}
	}
	for _, read := range latest {
		key := monthKey{key: read.Key(), month: models.MonthStart(read.LastReadAt, 0)}
		if current, ok := f.rows[key]; ok && !current.LastReadAt.Before(read.LastReadAt) {
			continue
		}
		f.rows[key] = read
	}
	return nil
}

func (f *Fake) FindLastReads(_ context.Context, objectIDs []string, since time.Time) ([]models.LastRead, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	wanted := map[string]bool{}
	for _, id := range objectIDs {
		wanted[id] = true
	}
	latest := map[string]models.LastRead{}
	var order []string
	for key, read := range f.rows {
		if !wanted[read.ObjectID] || key.month.Before(models.MonthStart(since, 0)) || read.LastReadAt.Before(since) {
			continue
		}
		current, ok := latest[read.Key()]
		if !ok {
			order = append(order, read.Key())
		}
		if !ok || read.LastReadAt.After(current.LastReadAt) {
			latest[read.Key()] = read
		}
	}
	reads := make([]models.LastRead, 0, len(order))
	for _, key := range order {
		reads = append(reads, latest[key])
	}
	return reads, nil
}

func (f *Fake) CreateMonthlyPartitions(_ context.Context, firstMonth time.Time, count int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	created := 0
	for offset := range count {
		month := models.MonthStart(firstMonth, offset)
		if !f.partitions[month] {
			f.partitions[month] = true
			created++
		}
	}
	return created, nil
}

func (f *Fake) DropPartitionsEndingBefore(_ context.Context, cutoff time.Time) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	dropped := 0
	for month := range f.partitions {
		if models.MonthStart(month, 1).After(cutoff) {
			continue
		}
		delete(f.partitions, month)
		for key := range f.rows {
			if key.month.Equal(month) {
				delete(f.rows, key)
			}
		}
		dropped++
	}
	return dropped, nil
}
