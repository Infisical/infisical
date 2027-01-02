package models

import "github.com/google/uuid"

type InviteTarget struct {
	Identifier   string
	User         *User
	Ambiguous    bool
	ActiveAccess bool
	DirectActive *bool
	DirectStatus *string
}

type LegacyProjectKey struct {
	OrgMembershipID uuid.UUID
	EncryptedKey    string
	Nonce           string
}
