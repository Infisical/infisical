package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	DefaultName = "Infisical Bot"
	GhostName   = "Infisical Bot (Ghost)"
)

type PrivateKey struct {
	Ciphertext, IV, Tag, Algorithm, Encoding string
}

type ProjectKey struct {
	Ciphertext, Nonce string
}

func (k ProjectKey) Present() bool { return k.Ciphertext != "" && k.Nonce != "" }

type Record struct {
	ID                                 uuid.UUID
	Name, ProjectID, PublicKey         string
	PrivateKey                         PrivateKey
	Active                             bool
	Ciphertext, Nonce, SenderPublicKey *string
	SenderID                           *uuid.UUID
	CreatedAt, UpdatedAt               time.Time
}

type Bot struct{ rec Record }

func New(projectID, name, publicKey string, privateKey *PrivateKey) (*Bot, error) {
	b := &Bot{rec: Record{ID: uuid.New(), ProjectID: projectID, Name: name}}
	if projectID == "" || name == "" {
		return nil, errutil.InternalServer("Project bot needs a project and name")
	}
	if err := b.replaceKeys(publicKey, privateKey); err != nil {
		return nil, err
	}
	return b, nil
}

func Restore(rec *Record) *Bot        { return &Bot{rec: *rec} }
func (b *Bot) Record() Record         { return b.rec }
func (b *Bot) ID() uuid.UUID          { return b.rec.ID }
func (b *Bot) ProjectID() string      { return b.rec.ProjectID }
func (b *Bot) PrivateKey() PrivateKey { return b.rec.PrivateKey }

func (b *Bot) HasActiveKey() bool {
	return b.rec.Active && b.rec.Ciphertext != nil && *b.rec.Ciphertext != "" && b.rec.Nonce != nil && *b.rec.Nonce != ""
}

func (b *Bot) ActiveKey() (ProjectKey, string, error) {
	if !b.HasActiveKey() || b.rec.SenderPublicKey == nil {
		return ProjectKey{}, "", errutil.InternalServer("Project bot is missing its encrypted project key or sender")
	}
	return ProjectKey{Ciphertext: *b.rec.Ciphertext, Nonce: *b.rec.Nonce}, *b.rec.SenderPublicKey, nil
}

func (b *Bot) Activate(key ProjectKey, senderID uuid.UUID) error {
	if !key.Present() {
		return errutil.NotFound("Bot key not found for bot in project with ID '%s'. Failed to set bot state to active.", b.rec.ID)
	}
	b.rec.Active = true
	b.rec.Ciphertext, b.rec.Nonce, b.rec.SenderID = &key.Ciphertext, &key.Nonce, &senderID
	return nil
}

func (b *Bot) Deactivate() {
	b.rec.Active = false
	b.rec.Ciphertext, b.rec.Nonce = nil, nil
}

func (b *Bot) RotateAndActivate(publicKey string, privateKey *PrivateKey, key ProjectKey, senderID uuid.UUID) error {
	next := *b
	if err := next.replaceKeys(publicKey, privateKey); err != nil {
		return err
	}
	if err := next.Activate(key, senderID); err != nil {
		return err
	}
	*b = next
	return nil
}

func (b *Bot) AttachInitialKey(key ProjectKey) {
	b.rec.Ciphertext, b.rec.Nonce = &key.Ciphertext, &key.Nonce
}

func (b *Bot) replaceKeys(publicKey string, privateKey *PrivateKey) error {
	if publicKey == "" || privateKey.Ciphertext == "" || privateKey.IV == "" || privateKey.Tag == "" ||
		privateKey.Algorithm == "" || privateKey.Encoding == "" {
		return errutil.InternalServer("Project bot key material is incomplete")
	}
	b.rec.PublicKey, b.rec.PrivateKey = publicKey, *privateKey
	return nil
}
