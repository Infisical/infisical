package models

import (
	"errors"
	"time"

	"github.com/google/uuid"
)

type ItemType string

const (
	ItemTypeCertificate ItemType = "certificate"
	ItemTypeCA          ItemType = "ca"
)

func (t ItemType) Valid() bool {
	switch t {
	case ItemTypeCertificate, ItemTypeCA:
		return true
	}
	return false
}

// Item is one CA or one certificate in a collection; exactly one of the two references is set.
type Item struct {
	id           uuid.UUID
	collectionID uuid.UUID
	itemType     ItemType
	itemID       uuid.UUID
	createdAt    time.Time
	updatedAt    time.Time
}

type ItemRecord struct {
	ID           uuid.UUID
	CollectionID uuid.UUID
	CAID         *uuid.UUID
	CertID       *uuid.UUID
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

func NewItem(collectionID uuid.UUID, itemType ItemType, itemID uuid.UUID) (*Item, error) {
	if !itemType.Valid() {
		return nil, errors.New("invalid PKI item type")
	}
	return &Item{collectionID: collectionID, itemType: itemType, itemID: itemID}, nil
}

// RestoreItem rejects a row with neither reference, as the TS transform does.
func RestoreItem(r ItemRecord) (*Item, error) {
	it := &Item{id: r.ID, collectionID: r.CollectionID, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt}
	switch {
	case r.CAID != nil:
		it.itemType, it.itemID = ItemTypeCA, *r.CAID
	case r.CertID != nil:
		it.itemType, it.itemID = ItemTypeCertificate, *r.CertID
	default:
		return nil, errors.New("invalid PKI Collection Item: must have either caId or certId")
	}
	return it, nil
}

func (i *Item) ID() uuid.UUID           { return i.id }
func (i *Item) CollectionID() uuid.UUID { return i.collectionID }
func (i *Item) Type() ItemType          { return i.itemType }
func (i *Item) ItemID() uuid.UUID       { return i.itemID }
func (i *Item) CreatedAt() time.Time    { return i.createdAt }
func (i *Item) UpdatedAt() time.Time    { return i.updatedAt }

func (i *Item) Record() ItemRecord {
	r := ItemRecord{ID: i.id, CollectionID: i.collectionID, CreatedAt: i.createdAt, UpdatedAt: i.updatedAt}
	id := i.itemID
	if i.itemType == ItemTypeCA {
		r.CAID = &id
	} else {
		r.CertID = &id
	}
	return r
}

// ListedItem is an item with the validity and name of the CA or certificate it points at.
type ListedItem struct {
	Item         *Item
	NotBefore    *time.Time
	NotAfter     *time.Time
	FriendlyName *string
}
