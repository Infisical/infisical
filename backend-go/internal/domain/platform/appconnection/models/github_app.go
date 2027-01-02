package models

import (
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type GitHubInstanceType string

const (
	GitHubCloud  GitHubInstanceType = "cloud"
	GitHubServer GitHubInstanceType = "server"
)

type GitHubAppRecord struct {
	ID                                         uuid.UUID
	Scope                                      Scope
	Name, AppID, ClientID, Slug                string
	EncryptedClientSecret, EncryptedPrivateKey []byte
	Owner, Host                                *string
	InstanceType                               GitHubInstanceType
	CreatedAt, UpdatedAt                       time.Time
}

type GitHubApp struct {
	record GitHubAppRecord
}

func NewGitHubApp(record *GitHubAppRecord, githubOrg string) *GitHubApp {
	app := RestoreGitHubApp(record)
	app.record.ID = uuid.New()
	if app.record.Owner == nil && githubOrg != "" {
		app.record.Owner = &githubOrg
	}
	if app.record.Host != nil && *app.record.Host == "" {
		app.record.Host = nil
	}
	return app
}

func RestoreGitHubApp(record *GitHubAppRecord) *GitHubApp {
	c := *record
	c.EncryptedClientSecret = slices.Clone(record.EncryptedClientSecret)
	c.EncryptedPrivateKey = slices.Clone(record.EncryptedPrivateKey)
	if record.Owner != nil {
		owner := *record.Owner
		c.Owner = &owner
	}
	if record.Host != nil {
		host := *record.Host
		c.Host = &host
	}
	if c.InstanceType != GitHubServer {
		c.InstanceType = GitHubCloud
	}
	return &GitHubApp{record: c}
}

func (a *GitHubApp) Record() GitHubAppRecord { return RestoreGitHubApp(&a.record).record }
func (a *GitHubApp) ID() uuid.UUID           { return a.record.ID }
func (a *GitHubApp) Scope() Scope            { return a.record.Scope }
func (a *GitHubApp) Name() string            { return a.record.Name }

func (a *GitHubApp) AssertUsableFrom(projectID *string) error {
	if projectID != nil && a.record.Scope.ProjectID != "" && a.record.Scope.ProjectID != *projectID {
		return GitHubAppNotUsable(a.ID(), *projectID)
	}
	return nil
}

func GitHubAppNotUsable(id uuid.UUID, projectID string) error {
	return errutil.BadRequest("GitHub App with id %s not found in this %s.", id, githubAppScopeNoun(projectID))
}

func GitHubAppNameTaken(name string, scope Scope, duplicateURL string) error {
	message := "A GitHub App with name \"" + name + "\" already exists in this " + githubAppScopeNoun(scope.ProjectID) + "."
	if duplicateURL != "" {
		message += fmt.Sprintf(" Note: a duplicate app was still created on GitHub (%s). Please delete it from your GitHub app settings.", duplicateURL)
	}
	return errutil.BadRequest("%s", message)
}

func GitHubAppNameBeingRegistered(name string, scope Scope) error {
	return errutil.BadRequest("A GitHub App with name \"%s\" is already being registered in this %s.", name, githubAppScopeNoun(scope.ProjectID))
}

func githubAppScopeNoun(projectID string) string {
	if projectID == "" {
		return "organization"
	}
	return "project"
}

func (a *GitHubApp) InUse() error { return a.inUse("a connection") }

func (a *GitHubApp) AssertDeletable(count int) error {
	switch {
	case count <= 0:
		return nil
	case count == 1:
		return a.inUse("1 connection")
	default:
		return a.inUse(fmt.Sprintf("%d connections", count))
	}
}

func (a *GitHubApp) inUse(usage string) error {
	return errutil.BadRequest("Cannot delete GitHub App \"%s\" while it is in use by %s. Remove those connections first.", a.Name(), usage)
}
