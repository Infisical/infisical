package service

import (
	"context"
	"math/rand/v2"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/store"
)

const maxTreeLockAttempts = 10

// HandleTreeCheckpointJob runs a folder-tree-checkpoint queue job.
func (s *Service) HandleTreeCheckpointJob(ctx context.Context, job TreeCheckpointJob) error {
	return s.treeCheckpoint(ctx, s.deps.Store, job)
}

// treeCheckpoint records the latest commit of every folder of the environment once TreeCheckpointWindow
// commits have passed since the last tree checkpoint. When another pod holds the environment's lock the job
// is queued again with a growing delay, up to maxTreeLockAttempts times.
func (s *Service) treeCheckpoint(ctx context.Context, st store.Store, job TreeCheckpointJob) error {
	if job.FailedToAcquireLockCount > 1 {
		if err := s.deps.Locks.ClearTreeCheckpoint(ctx, job.EnvID); err != nil {
			s.logger.InfoContext(ctx, "no stale folder tree checkpoint lock", "envId", job.EnvID)
		}
	}
	ttl := 15 * time.Second
	if job.FailedToAcquireLockCount > 3 {
		ttl = 60 * time.Second
	}
	release, err := s.deps.Locks.AcquireTreeCheckpoint(ctx, job.EnvID, ttl)
	if err != nil {
		return s.retryTreeCheckpoint(ctx, job)
	}
	defer func() {
		if err := release(context.WithoutCancel(ctx)); err != nil {
			s.logger.ErrorContext(ctx, "failed to release folder tree checkpoint lock", "envId", job.EnvID, "error", err)
			_ = s.deps.Locks.ClearTreeCheckpoint(context.WithoutCancel(ctx), job.EnvID)
		}
	}()
	return s.createTreeCheckpoint(ctx, st, job.EnvID, job.FolderCommitID)
}

func (s *Service) retryTreeCheckpoint(ctx context.Context, job TreeCheckpointJob) error {
	if job.FailedToAcquireLockCount >= maxTreeLockAttempts {
		s.logger.ErrorContext(ctx, "gave up on folder tree checkpoint after repeated lock failures", "envId", job.EnvID)
		if err := s.deps.Locks.ClearTreeCheckpoint(ctx, job.EnvID); err != nil {
			s.logger.ErrorContext(ctx, "failed to clear folder tree checkpoint lock", "envId", job.EnvID, "error", err)
		}
		return nil
	}
	job.FailedToAcquireLockCount++
	return s.deps.Queue.ScheduleTreeCheckpoint(ctx, job, retryDelay(job.FailedToAcquireLockCount))
}

// retryDelay is 5s doubling per failure, capped at 30s, with 50-100% jitter.
func retryDelay(failures int) time.Duration {
	delay := min(5*time.Second<<failures, 30*time.Second)
	return time.Duration(float64(delay) * (0.5 + rand.Float64()*0.5))
}

func (s *Service) createTreeCheckpoint(ctx context.Context, st store.Store, envID uuid.UUID, folderCommitID *uuid.UUID) error {
	latestCheckpoint, err := st.LatestTreeCheckpoint(ctx, envID)
	if err != nil {
		return err
	}
	var commitID uuid.UUID
	if folderCommitID != nil {
		commit, err := st.FindCommit(ctx, *folderCommitID)
		if err != nil || commit == nil {
			return err
		}
		commitID = commit.ID
	} else {
		commit, err := st.LatestEnvCommit(ctx, envID)
		if err != nil || commit == nil {
			return err
		}
		commitID = commit.ID
	}
	if latestCheckpoint != nil {
		since, err := st.CountEnvCommitsAfter(ctx, envID, latestCheckpoint.CommitNumber)
		if err != nil {
			return err
		}
		if since < s.deps.TreeCheckpointWindow {
			return nil
		}
	}
	folders, err := st.EnvFolders(ctx, envID)
	if err != nil {
		return err
	}
	var ids []uuid.UUID
	for _, f := range sortByHierarchy(folders) {
		if !f.IsReserved {
			ids = append(ids, f.ID)
		}
	}
	commits, err := st.LatestCommitsOf(ctx, ids)
	if err != nil {
		return err
	}
	entries := make([]store.TreeEntry, len(commits))
	for i, c := range commits {
		entries[i] = store.TreeEntry{FolderID: c.FolderID, FolderCommitID: c.ID, CommitNumber: c.CommitID}
	}
	return st.InsertTreeCheckpoint(ctx, commitID, entries)
}

// sortByHierarchy orders folders breadth first from the roots: folders without a parent, or whose parent
// is not in the list.
func sortByHierarchy(folders []store.Folder) []store.Folder {
	known := make(map[uuid.UUID]bool, len(folders))
	children := map[uuid.UUID][]store.Folder{}
	for _, f := range folders {
		known[f.ID] = true
	}
	var level []store.Folder
	for _, f := range folders {
		if f.ParentID == nil || !known[*f.ParentID] {
			level = append(level, f)
		} else {
			children[*f.ParentID] = append(children[*f.ParentID], f)
		}
	}
	out := make([]store.Folder, 0, len(folders))
	for len(level) > 0 {
		out = append(out, level...)
		var next []store.Folder
		for _, f := range level {
			next = append(next, children[f.ID]...)
		}
		level = next
	}
	return out
}
