package handler

import (
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
)

type Settings struct {
	ProjectID     string  `json:"projectId"`
	GatewayID     *string `json:"gatewayId"`
	GatewayPoolID *string `json:"gatewayPoolId"`
}

func toSettings(settings *models.ProjectSettings) Settings {
	executor := settings.Executor()
	return Settings{ProjectID: settings.ProjectID(), GatewayID: executor.GatewayID, GatewayPoolID: executor.GatewayPoolID}
}

// Lock is the TS discriminated union: a run lock carries runId, a user lock userId and reason.
type Lock struct {
	Kind     models.LockKind `json:"kind"`
	RunID    *string         `json:"runId,omitempty"`
	UserID   *string         `json:"userId,omitempty"`
	Reason   *string         `json:"reason,omitempty"`
	LockedAt time.Time       `json:"lockedAt"`
}

func toLock(stack *models.Stack) *Lock {
	lock := stack.Lock()
	if lock == nil {
		return nil
	}
	out := &Lock{Kind: lock.Kind, LockedAt: lock.LockedAt}
	switch lock.Kind {
	case models.LockKindRun:
		out.RunID = &lock.RunID
	case models.LockKindUser:
		out.UserID, out.Reason = &lock.UserID, &lock.Reason
	}
	return out
}

type Stack struct {
	ID                    string        `json:"id"`
	ProjectID             string        `json:"projectId"`
	Name                  string        `json:"name"`
	Description           string        `json:"description"`
	Engine                models.Engine `json:"engine"`
	EngineVersion         string        `json:"engineVersion"`
	CustomImage           *string       `json:"customImage"`
	CustomCommand         *string       `json:"customCommand"`
	WorkingDirectory      string        `json:"workingDirectory"`
	AutoApply             bool          `json:"autoApply"`
	Branch                *string       `json:"branch"`
	TriggerPaths          []string      `json:"triggerPaths"`
	CurrentStateVersionID *string       `json:"currentStateVersionId"`
	Lock                  *Lock         `json:"lock"`
	CreatedAt             time.Time     `json:"createdAt"`
}

func toStack(stack *models.Stack) Stack {
	r := stack.Record()
	paths := r.TriggerPaths
	if paths == nil {
		paths = []string{}
	}
	return Stack{
		ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Description: r.Description, Engine: r.Engine,
		EngineVersion: r.EngineVersion, CustomImage: r.CustomImage, CustomCommand: r.CustomCommand,
		WorkingDirectory: r.WorkingDir, AutoApply: r.AutoApply, Branch: r.Branch, TriggerPaths: paths,
		CurrentStateVersionID: r.CurrentStateVersionID, Lock: toLock(stack), CreatedAt: r.CreatedAt,
	}
}

type StackOverview struct {
	Stack
	LatestRun *Run `json:"latestRun"`
}

type RunLinks struct {
	Commit      *string `json:"commit"`
	Branch      *string `json:"branch"`
	PullRequest *string `json:"pullRequest"`
}

type Run struct {
	ID                 string              `json:"id"`
	ProjectID          string              `json:"projectId"`
	StackID            string              `json:"stackId"`
	Status             models.RunStatus    `json:"status"`
	Kind               models.RunKind      `json:"kind"`
	Trigger            models.RunTrigger   `json:"trigger"`
	Message            string              `json:"message"`
	Branch             string              `json:"branch"`
	CommitSha          string              `json:"commitSha"`
	Repository         *string             `json:"repository"`
	VcsProvider        *models.VcsProvider `json:"vcsProvider"`
	Links              *RunLinks           `json:"links"`
	PullRequestNumber  *int                `json:"pullRequestNumber"`
	CreatedByUserID    *string             `json:"createdByUserId"`
	ConfirmedByUserID  *string             `json:"confirmedByUserId"`
	AutoApply          bool                `json:"autoApply"`
	Engine             models.Engine       `json:"engine"`
	EngineVersion      string              `json:"engineVersion"`
	WorkingDirectory   string              `json:"workingDirectory"`
	ResourcesToAdd     *int                `json:"resourcesToAdd"`
	ResourcesToChange  *int                `json:"resourcesToChange"`
	ResourcesToDestroy *int                `json:"resourcesToDestroy"`
	ErrorMessage       *string             `json:"errorMessage"`
	StartedAt          *time.Time          `json:"startedAt"`
	FinishedAt         *time.Time          `json:"finishedAt"`
	CreatedAt          time.Time           `json:"createdAt"`
}

func toRun(run *models.Run) *Run {
	r := run.Record()
	var links *RunLinks
	if l := models.VcsSourceLinks(r.VcsProvider, r.Repository, r.Branch, r.CommitSha, r.PullRequestNumber); l != nil {
		links = &RunLinks{Commit: l.Commit, Branch: l.Branch, PullRequest: l.PullRequest}
	}
	return &Run{
		ID: r.ID, ProjectID: r.ProjectID, StackID: r.StackID, Status: r.Status, Kind: r.Kind, Trigger: r.Trigger,
		Message: r.Message, Branch: r.Branch, CommitSha: r.CommitSha, Repository: r.Repository,
		VcsProvider: r.VcsProvider, Links: links, PullRequestNumber: r.PullRequestNumber,
		CreatedByUserID: r.CreatedByUserID, ConfirmedByUserID: r.ConfirmedByUserID, AutoApply: r.AutoApply,
		Engine: r.Engine, EngineVersion: r.EngineVersion, WorkingDirectory: r.WorkingDir,
		ResourcesToAdd: r.ResourcesToAdd, ResourcesToChange: r.ResourcesToChange, ResourcesToDestroy: r.ResourcesToDestroy,
		ErrorMessage: r.ErrorMessage, StartedAt: r.StartedAt, FinishedAt: r.FinishedAt, CreatedAt: r.CreatedAt,
	}
}
