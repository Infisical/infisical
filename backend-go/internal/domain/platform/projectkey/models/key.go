package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type Record struct {
	ID                   uuid.UUID
	ProjectID            string
	ReceiverID           string
	SenderID             *uuid.UUID
	EncryptedKey         string
	Nonce                string
	SenderPublicKey      string
	CreatedAt, UpdatedAt time.Time
}

type Key struct{ record Record }

func New(projectID, receiverID string, senderID uuid.UUID, encryptedKey, nonce string) (*Key, error) {
	if projectID == "" || receiverID == "" || senderID == uuid.Nil {
		return nil, errutil.InternalServer("Project key needs a project, receiver, and sender")
	}
	return &Key{record: Record{ProjectID: projectID, ReceiverID: receiverID, SenderID: &senderID, EncryptedKey: encryptedKey, Nonce: nonce}}, nil
}

func Restore(record *Record) *Key { return &Key{record: *record} }

func (k *Key) Record() Record { return k.record }
