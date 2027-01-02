// Package models holds what PAM adds to an approvals request: the account it is for and how it is accessed.
package models

import (
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

type AccessType string

const (
	AccessSession    AccessType = "session"
	AccessCredential AccessType = "credential"
)

// Account is the PAM account a request is raised for, with the template settings requests read.
type Account struct {
	ID          string
	ProjectID   string
	Name        string
	FolderID    *string
	FolderName  *string
	AccountType *string
	// MaxAccessDurationSeconds is set only when the template requires approval and caps access.
	MaxAccessDurationSeconds *int
	AllowBreakGlass          bool
}

// BelongsTo reports whether the account is in the project; an account elsewhere is reported as not found.
func (a *Account) BelongsTo(projectID string) bool { return a != nil && a.ProjectID == projectID }

// AssertInFolder refuses accounts outside any folder, since approval policies live on folders.
func (a *Account) AssertInFolder() error {
	if a.FolderID == nil {
		return errutil.BadRequest("Account must be in a folder to require approval")
	}
	return nil
}

// AccountPath is the 'folderName/accountName' form the CLI uses to name an account.
type AccountPath struct {
	Folder  string
	Account string
}

func ParseAccountPath(path string) (AccountPath, error) {
	folder, account, found := strings.Cut(path, "/")
	if !found || folder == "" || account == "" {
		return AccountPath{}, errutil.BadRequest("Path must be in the format 'folderName/accountName'")
	}
	return AccountPath{Folder: folder, Account: account}, nil
}

const minBreakGlassReason = 10

// CreateInput is an access request as the requester submitted it.
type CreateInput struct {
	AccountID            *string
	Path                 *string
	Reason               *string
	Duration             string
	AccessType           AccessType
	BreakGlass           bool
	DeviceVerificationID *string
}

// TrimmedReason is the reason without surrounding whitespace, or nil when nothing is left.
func (in *CreateInput) TrimmedReason() *string {
	if in.Reason == nil {
		return nil
	}
	reason := strings.TrimSpace(*in.Reason)
	if reason == "" {
		return nil
	}
	return &reason
}

// Validate checks the rules that need nothing but the input, in the order the TS service applies them.
func (in *CreateInput) Validate() error {
	if in.AccountID == nil && in.Path == nil {
		return errutil.BadRequest("Either 'accountId' or 'path' is required")
	}
	if in.BreakGlass {
		reason := in.TrimmedReason()
		if reason == nil || len([]rune(*reason)) < minBreakGlassReason {
			return errutil.BadRequest("A reason of at least 10 characters is required to break glass. It is recorded in the audit log.")
		}
	}
	return nil
}
