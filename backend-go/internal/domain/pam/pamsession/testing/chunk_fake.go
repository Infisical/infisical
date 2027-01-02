package pamsessiontest

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/store"
)

// FakeChunkStore is an in-memory store.ChunkStore. It reads sessions from the FakeStore it is given
// to scope byte totals to an org tree.
type FakeChunkStore struct {
	mu       sync.Mutex
	sessions *FakeStore
	chunks   []models.Chunk
}

var _ store.ChunkStore = (*FakeChunkStore)(nil)

func NewFakeChunkStore(sessions *FakeStore) *FakeChunkStore {
	return &FakeChunkStore{sessions: sessions}
}

// All returns every stored chunk, for assertions.
func (f *FakeChunkStore) All() []models.Chunk {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]models.Chunk(nil), f.chunks...)
}

func (f *FakeChunkStore) ListBySession(_ context.Context, sessionID uuid.UUID) ([]models.Chunk, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.bySession(sessionID), nil
}

func (f *FakeChunkStore) bySession(sessionID uuid.UUID) []models.Chunk {
	out := []models.Chunk{}
	for _, c := range f.chunks {
		if c.SessionID == sessionID {
			out = append(out, c)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ChunkIndex < out[j].ChunkIndex })
	return out
}

func (f *FakeChunkStore) ListBySessionPage(_ context.Context, sessionID uuid.UUID, offset, limit int) ([]models.Chunk, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	all := f.bySession(sessionID)
	all = all[min(offset, len(all)):]
	return all[:min(limit, len(all))], nil
}

func (f *FakeChunkStore) FindByIndex(_ context.Context, sessionID uuid.UUID, chunkIndex int) (*models.Chunk, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.chunks {
		if c.SessionID == sessionID && c.ChunkIndex == chunkIndex {
			found := c
			return &found, nil
		}
	}
	return nil, nil //nolint:nilnil // see store.ChunkStore
}

func (f *FakeChunkStore) InsertIgnoreDuplicate(_ context.Context, chunk models.Chunk) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.chunks {
		if c.SessionID == chunk.SessionID && c.ChunkIndex == chunk.ChunkIndex {
			return false, nil
		}
	}
	chunk.ID = uuid.New()
	chunk.CreatedAt = time.Now()
	f.chunks = append(f.chunks, chunk)
	return true, nil
}

func (f *FakeChunkStore) SumPostgresBytesInOrgTree(_ context.Context, rootOrgID uuid.UUID) (int64, error) {
	f.mu.Lock()
	chunks := append([]models.Chunk(nil), f.chunks...)
	f.mu.Unlock()
	var total int64
	for _, c := range chunks {
		if org, ok := f.sessions.rootOrgOf(c.SessionID); ok && org == rootOrgID && c.StorageBackend == models.StoragePostgres {
			total += c.CiphertextBytes
		}
	}
	return total, nil
}

func (f *FakeChunkStore) SumPostgresBytesBySession(_ context.Context, sessionID uuid.UUID) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var total int64
	for _, c := range f.chunks {
		if c.SessionID == sessionID && c.StorageBackend == models.StoragePostgres {
			total += c.CiphertextBytes
		}
	}
	return total, nil
}
