// Package models holds the legacy PKI alert: a daily email about the CAs and certificates of one PKI
// collection that expire in a set number of days.
package models

import (
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	MinRecipients = 1
	MaxRecipients = 5
)

type Alert struct {
	ID              uuid.UUID
	CreatedAt       time.Time
	UpdatedAt       time.Time
	ProjectID       string
	CollectionID    uuid.UUID
	Name            string
	AlertBeforeDays int
	RecipientEmails string
}

// JoinRecipients is the stored form of a recipient list.
func JoinRecipients(emails []string) string { return strings.Join(emails, ",") }

// Changes is an edit; nil fields keep their value.
type Changes struct {
	Name            *string
	AlertBeforeDays *int
	CollectionID    *uuid.UUID
	Emails          []string
}

func (a Alert) Apply(c Changes) Alert {
	if c.Name != nil {
		a.Name = *c.Name
	}
	if c.AlertBeforeDays != nil {
		a.AlertBeforeDays = *c.AlertBeforeDays
	}
	if c.CollectionID != nil {
		a.CollectionID = *c.CollectionID
	}
	if c.Emails != nil {
		a.RecipientEmails = JoinRecipients(c.Emails)
	}
	return a
}
