package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const GitHubManifestTTL = 10 * time.Minute

type GitHubManifestRecord struct {
	ID                       uuid.UUID
	Scope                    Scope
	ActorID, ActorType       string
	AuthMethod               *string
	Name                     string
	InstanceType             GitHubInstanceType
	GitHubOrg, GitHubHost    string
	GatewayID, GatewayPoolID *uuid.UUID
	InstallState             string
}

type GitHubManifestState struct {
	record    GitHubManifestRecord
	expiresAt time.Time
}

func NewGitHubManifestState(record *GitHubManifestRecord) GitHubManifestState {
	state := GitHubManifestState{record: *record}
	state.record.ID = uuid.New()
	if state.record.ActorType != "user" {
		state.record.AuthMethod = nil
	}
	return state
}

func RestoreGitHubManifestState(record *GitHubManifestRecord, expiresAt time.Time) (GitHubManifestState, error) {
	if record.ID == uuid.Nil || expiresAt.IsZero() {
		return GitHubManifestState{}, InvalidGitHubManifestState()
	}
	return GitHubManifestState{record: *record, expiresAt: expiresAt}, nil
}

func InvalidGitHubManifestState() error {
	return errutil.BadRequest("Invalid or expired GitHub manifest state. Please try again.")
}

func (s *GitHubManifestState) Record() GitHubManifestRecord { return s.record }

func (s *GitHubManifestState) Remaining(now time.Time) time.Duration {
	if s.expiresAt.IsZero() {
		return GitHubManifestTTL
	}
	return time.Duration(max(1, s.expiresAt.Unix()-now.Unix())) * time.Second
}
