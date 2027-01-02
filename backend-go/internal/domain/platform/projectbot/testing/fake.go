package projectbottest

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectbot/models"
)

type FakeStore struct {
	mu      sync.Mutex
	bots    map[string]models.Record
	senders map[uuid.UUID]string
}

func NewFakeStore() *FakeStore {
	return &FakeStore{bots: make(map[string]models.Record), senders: make(map[uuid.UUID]string)}
}

func (f *FakeStore) SetSenderPublicKey(id uuid.UUID, key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.senders[id] = key
}

func (f *FakeStore) FindByID(_ context.Context, id string) (*models.Bot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.bots[id]
	if !ok {
		return nil, nil //nolint:nilnil // missing row, per Store contract
	}
	return models.Restore(&rec), nil
}

func (f *FakeStore) FindByProject(_ context.Context, projectID string) (*models.Bot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.findByProject(projectID), nil
}

func (f *FakeStore) findByProject(projectID string) *models.Bot {
	for _, rec := range f.bots {
		if rec.ProjectID == projectID {
			if rec.SenderID != nil {
				if pub, ok := f.senders[*rec.SenderID]; ok {
					rec.SenderPublicKey = &pub
				}
			}
			return models.Restore(&rec)
		}
	}
	return nil
}

func (f *FakeStore) CreateIfMissing(_ context.Context, bot *models.Bot) (*models.Bot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if existing := f.findByProject(bot.ProjectID()); existing != nil {
		return existing, nil
	}
	rec := bot.Record()
	rec.CreatedAt = time.Now().UTC()
	rec.UpdatedAt = rec.CreatedAt
	rec.SenderPublicKey = nil
	f.bots[rec.ID.String()] = rec
	return models.Restore(&rec), nil
}

func (f *FakeStore) SaveActivation(_ context.Context, bot *models.Bot) (*models.Bot, error) {
	return f.save(bot, false)
}

func (f *FakeStore) SaveRotatedKeys(_ context.Context, bot *models.Bot) (*models.Bot, error) {
	return f.save(bot, true)
}

func (f *FakeStore) save(bot *models.Bot, rotate bool) (*models.Bot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	id := bot.ID().String()
	rec, ok := f.bots[id]
	if !ok {
		return nil, nil //nolint:nilnil // missing row, per Store contract
	}
	in := bot.Record()
	rec.Active, rec.Ciphertext, rec.Nonce = in.Active, in.Ciphertext, in.Nonce
	if in.Active || rotate {
		rec.SenderID = in.SenderID
	}
	if rotate {
		rec.PublicKey, rec.PrivateKey = in.PublicKey, in.PrivateKey
	}
	rec.UpdatedAt = time.Now().UTC()
	f.bots[id] = rec
	return models.Restore(&rec), nil
}
