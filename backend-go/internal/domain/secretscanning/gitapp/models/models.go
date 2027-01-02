// Package models holds the legacy, GitHub App based Secret Scanning: an organization installs the app, and pushes to
// its repositories are scanned into risks. Secret Scanning v2 (package datasource) replaces it.
package models

import (
	"slices"
	"time"

	"github.com/google/uuid"
)

type RiskStatus string

const (
	RiskFalsePositive RiskStatus = "RESOLVED_FALSE_POSITIVE"
	RiskRevoked       RiskStatus = "RESOLVED_REVOKED"
	RiskNotRevoked    RiskStatus = "RESOLVED_NOT_REVOKED"
	RiskUnresolved    RiskStatus = "UNRESOLVED"
)

func (s RiskStatus) IsResolved() bool {
	switch s {
	case RiskFalsePositive, RiskRevoked, RiskNotRevoked:
		return true
	case RiskUnresolved:
		return false
	}
	return false
}

// Risk is a secret the scanner found in a commit. Every column but the ids is nullable.
type Risk struct {
	ID                         uuid.UUID
	Description                *string
	StartLine                  *string
	EndLine                    *string
	StartColumn                *string
	EndColumn                  *string
	File                       *string
	SymlinkFile                *string
	Commit                     *string
	Entropy                    *string
	Author                     *string
	Email                      *string
	Date                       *string
	Message                    *string
	Tags                       []string
	RuleID                     *string
	Fingerprint                *string
	FingerPrintWithoutCommitID *string
	IsFalsePositive            *bool
	IsResolved                 *bool
	RiskOwner                  *string
	InstallationID             string
	RepositoryID               *string
	RepositoryLink             *string
	RepositoryFullName         *string
	PusherName                 *string
	PusherEmail                *string
	Status                     *string
	OrgID                      uuid.UUID
	CreatedAt                  time.Time
	UpdatedAt                  time.Time
}

type ResolvedStatus string

const (
	ResolvedAll    ResolvedStatus = "all"
	ResolvedOnly   ResolvedStatus = "resolved"
	UnresolvedOnly ResolvedStatus = "unresolved"
)

const (
	OrderByCreatedAt = "createdAt"
	OrderByName      = "name"
	DefaultRiskLimit = 100
	MaxRiskLimit     = 20000
)

// IsResolvedFilter is nil when the filter does not narrow by resolution.
func (s ResolvedStatus) IsResolvedFilter() *bool {
	switch s {
	case ResolvedOnly:
		return new(true)
	case UnresolvedOnly:
		return new(false)
	case ResolvedAll, "":
		return nil
	}
	return nil
}

type RiskFilter struct {
	Offset          int
	Limit           int
	OrderBy         string
	Descending      bool
	RepositoryNames []string
	ResolvedStatus  ResolvedStatus
}

type InstallSession struct {
	SessionID string
	OrgID     uuid.UUID
	UserID    *uuid.UUID
}

// CanUseSecretScanning is false on Infisical Cloud for an organization outside SECRET_SCANNING_ORG_WHITELIST.
func CanUseSecretScanning(isCloud bool, orgWhitelist []string, orgID string) bool {
	return !isCloud || slices.Contains(orgWhitelist, orgID)
}
