package service

import (
	"context"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// maxLogChunksPerRead keeps one poll of a run's output small; the caller pages with the cursor.
const maxLogChunksPerRead = 200

// RunLogs is the output after a cursor. NextCursor stays at the cursor sent when nothing new was written.
type RunLogs struct {
	Text       string
	NextCursor *string
	IsComplete bool
}

// ListRuns returns a page of a stack's runs, newest first.
func (s *Service) ListRuns(ctx context.Context, actor *auth.Identity, in store.RunListInput) ([]*models.Run, int, error) {
	if err := s.assertCanReadRuns(ctx, actor, in.ProjectID); err != nil {
		return nil, 0, err
	}
	if _, err := s.FindStackForProject(ctx, in.StackRef); err != nil {
		return nil, 0, err
	}
	return s.deps.Stores.Runs.List(ctx, in)
}

func (s *Service) GetRun(ctx context.Context, actor *auth.Identity, ref store.StackRef, runID string) (*models.Run, []*models.RunJob, error) {
	if err := s.assertCanReadRuns(ctx, actor, ref.ProjectID); err != nil {
		return nil, nil, err
	}
	run, err := s.deps.Stores.Runs.FindByID(ctx, ref, runID)
	if err != nil {
		return nil, nil, err
	}
	if run == nil {
		return nil, nil, errutil.NotFound("Run '%s' not found", runID)
	}
	jobs, err := s.deps.Stores.RunJobs.ListByRunID(ctx, run.ID())
	if err != nil {
		return nil, nil, err
	}
	return run, jobs, nil
}

func (s *Service) RunLogs(ctx context.Context, actor *auth.Identity, ref store.StackRef, runID string, cursor *string) (*RunLogs, error) {
	run, _, err := s.GetRun(ctx, actor, ref, runID)
	if err != nil {
		return nil, err
	}
	chunks, err := s.deps.Stores.RunLogs.ListByRunID(ctx, runID, cursor, maxLogChunksPerRead)
	if err != nil {
		return nil, err
	}
	logs := &RunLogs{NextCursor: cursor, IsComplete: len(chunks) < maxLogChunksPerRead && run.IsTerminal()}
	if len(chunks) == 0 {
		return logs, nil
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, ref.ProjectID)
	if err != nil {
		return nil, err
	}
	var text []byte
	for _, chunk := range chunks {
		part, err := cipher.Decrypt(chunk.EncryptedChunk)
		if err != nil {
			return nil, err
		}
		text = append(text, part...)
	}
	logs.Text = string(text)
	logs.NextCursor = &chunks[len(chunks)-1].ID
	return logs, nil
}

// RunPlanReview is nil until the run's plan has been uploaded.
func (s *Service) RunPlanReview(ctx context.Context, actor *auth.Identity, ref store.StackRef, runID string) (*models.PlanReview, error) {
	if _, _, err := s.GetRun(ctx, actor, ref, runID); err != nil {
		return nil, err
	}
	encrypted, err := s.deps.Stores.Runs.FindPlanReview(ctx, runID)
	if err != nil || encrypted == nil {
		return nil, err
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, ref.ProjectID)
	if err != nil {
		return nil, err
	}
	raw, err := cipher.Decrypt(encrypted)
	if err != nil {
		return nil, err
	}
	return models.ParsePlanReview(raw)
}

func (s *Service) assertCanReadRuns(ctx context.Context, actor *auth.Identity, projectID string) error {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return permission.Assert(ActionRead, SubjectRuns)
}
