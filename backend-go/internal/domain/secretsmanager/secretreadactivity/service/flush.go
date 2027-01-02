package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/models"
	"github.com/infisical/api/internal/platform/keystore"
)

// ConsumeReadStream is the flush cron job. A run can outlast the next fire under load; the upsert
// makes overlap harmless but doubles the work when the stream is behind, so a run that finds the
// lock held skips and leaves the backlog to the next one.
func (s *Service) ConsumeReadStream(ctx context.Context) error {
	lock, err := s.deps.KeyStore.AcquireLock(ctx, []string{keystore.PrefixSecretReadActivityConsumerLock}, consumerLockTTL, &keystore.LockSettings{NoRetry: true})
	if err != nil {
		return nil
	}
	defer func() { _ = lock.Release(context.WithoutCancel(ctx)) }()
	return s.flush(ctx)
}

// flush trims entries only after they are written, so a failed batch is retried on the next run;
// the upsert makes the retry harmless.
func (s *Service) flush(ctx context.Context) error {
	entries, lastID, err := s.deps.KeyStore.StreamCollect(ctx, keystore.PrefixSecretReadActivityStream, flushBatchSize, flushMaxEntries)
	if err != nil {
		return err
	}
	if len(entries) == 0 || lastID == "" {
		return nil
	}
	if len(entries) >= flushMaxEntries {
		s.logger.Warn(fmt.Sprintf("secret-read-activity: stream backlog hit the collection ceiling [collected=%d] [maxEntries=%d]; the oldest reads risk being dropped by the stream's MAXLEN cap", len(entries), flushMaxEntries))
	}

	var projectOrder []string
	byProject := map[string][]models.StreamEntry{}
	for _, entry := range entries {
		var read models.StreamEntry
		if err := json.Unmarshal([]byte(entry.Values["data"]), &read); err != nil {
			s.logger.Error("secret-read-activity: Skipping unparseable stream entry", "error", err)
			continue
		}
		if _, ok := byProject[read.ProjectID]; !ok {
			projectOrder = append(projectOrder, read.ProjectID)
		}
		byProject[read.ProjectID] = append(byProject[read.ProjectID], read)
	}

	var rows []models.LastRead
	for _, projectID := range projectOrder {
		projectRows, err := s.resolveProjectReads(ctx, projectID, byProject[projectID])
		if err != nil {
			return err
		}
		rows = append(rows, projectRows...)
	}
	// A read that waited in the stream past the window counts for nothing, and its month's partition
	// may already be dropped, so writing it would fail the whole batch on every retry.
	windowStart := models.WindowStart(s.deps.Now())
	var inWindow []models.LastRead
	for _, row := range rows {
		if !row.LastReadAt.Before(windowStart) {
			inWindow = append(inWindow, row)
		}
	}
	if err := s.deps.Store.UpsertLastReads(ctx, inWindow); err != nil {
		return err
	}
	if _, err := s.deps.KeyStore.StreamTrim(ctx, keystore.PrefixSecretReadActivityStream, lastID, true); err != nil {
		return err
	}
	s.logger.Info(fmt.Sprintf("secret-read-activity: Flushed read stream [entries=%d] [rows=%d]", len(entries), len(rows)))
	return nil
}

func (s *Service) resolveProjectReads(ctx context.Context, projectID string, reads []models.StreamEntry) ([]models.LastRead, error) {
	folders, err := s.deps.Folders.ListProjectFolders(ctx, projectID)
	if err != nil {
		return nil, err
	}
	tree := models.NewFolderTree(folders)

	var rows []models.LastRead
	row := func(read models.StreamEntry, objectType models.ObjectType, objectID string) (models.LastRead, error) {
		readAt, err := time.Parse(time.RFC3339Nano, read.ReadAt)
		return models.LastRead{ObjectID: objectID, ObjectType: objectType, ActorID: read.ActorID, ActorType: read.ActorType, LastReadAt: readAt}, err
	}
	var secretIDs []string
	for _, read := range reads {
		secretIDs = append(secretIDs, read.SecretIDs...)
		if read.Environment == nil || read.SecretPath == nil {
			continue
		}
		folderID, ok := tree.FolderAt(*read.Environment, *read.SecretPath)
		if !ok {
			continue
		}
		ids := []string{folderID}
		if read.Recursive != nil && *read.Recursive {
			ids = tree.Subtree(folderID)
		}
		for _, id := range ids {
			r, err := row(read, models.ObjectFolder, id)
			if err != nil {
				return nil, errors.Join(errors.New("secret-read-activity: bad readAt"), err)
			}
			rows = append(rows, r)
		}
	}
	if len(secretIDs) == 0 {
		return rows, nil
	}

	sourceByCopy, err := s.replicatedSourceIDs(ctx, tree, secretIDs)
	if err != nil {
		return nil, err
	}
	for _, read := range reads {
		objectType := models.ObjectSecretUnexpanded
		if read.ReferencesExpanded != nil && *read.ReferencesExpanded {
			objectType = models.ObjectSecret
		}
		for _, secretID := range read.SecretIDs {
			if source, ok := sourceByCopy[secretID]; ok {
				secretID = source
			}
			r, err := row(read, objectType, secretID)
			if err != nil {
				return nil, errors.Join(errors.New("secret-read-activity: bad readAt"), err)
			}
			rows = append(rows, r)
		}
	}
	return rows, nil
}

// replicatedSourceIDs maps each read copy a replication import made to the secret it was copied
// from. It is looked up by folder, so the query is bounded by the replicas rather than by how many
// secrets were read.
func (s *Service) replicatedSourceIDs(ctx context.Context, tree *models.FolderTree, secretIDs []string) (map[string]string, error) {
	importByReplicaFolder := map[string]string{}
	var replicaFolders []string
	for _, folder := range tree.Folders() {
		if importID, ok := folder.ReplicationImportID(); ok {
			importByReplicaFolder[folder.ID] = importID
			replicaFolders = append(replicaFolders, folder.ID)
		}
	}
	if len(replicaFolders) == 0 {
		return nil, nil
	}
	read := map[string]bool{}
	for _, id := range secretIDs {
		read[id] = true
	}
	inReplicas, err := s.deps.Replicas.FindSecretsInFolders(ctx, replicaFolders, false)
	if err != nil {
		return nil, err
	}
	var copies []SecretRef
	importIDs := map[string]bool{}
	var importList []string
	for _, secret := range inReplicas {
		if !read[secret.ID] {
			continue
		}
		copies = append(copies, secret)
		if importID := importByReplicaFolder[secret.FolderID]; !importIDs[importID] {
			importIDs[importID] = true
			importList = append(importList, importID)
		}
	}
	if len(copies) == 0 {
		return nil, nil
	}
	imports, err := s.deps.Replicas.FindImportSources(ctx, importList)
	if err != nil {
		return nil, err
	}
	sourceFolderByImport := map[string]string{}
	var sourceFolders []string
	for _, imp := range imports {
		if folderID, ok := tree.FolderAt(imp.Environment, imp.Path); ok {
			sourceFolderByImport[imp.ID] = folderID
			sourceFolders = append(sourceFolders, folderID)
		}
	}
	sources, err := s.deps.Replicas.FindSecretsInFolders(ctx, sourceFolders, true)
	if err != nil {
		return nil, err
	}
	sourceByFolderAndKey := map[string]string{}
	for _, source := range sources {
		sourceByFolderAndKey[source.FolderID+":"+source.Key] = source.ID
	}
	sourceByCopy := map[string]string{}
	for _, copy := range copies {
		sourceFolder, ok := sourceFolderByImport[importByReplicaFolder[copy.FolderID]]
		if !ok {
			continue
		}
		if sourceID, ok := sourceByFolderAndKey[sourceFolder+":"+copy.Key]; ok {
			sourceByCopy[copy.ID] = sourceID
		}
	}
	return sourceByCopy, nil
}

// MaintainPartitions is the daily partition job. It runs daily although a month's partition is
// needed once: partitions exist months ahead, so a missed run costs nothing, and an instance back
// from a longer outage gets them within a day while its reads wait in the stream.
func (s *Service) MaintainPartitions(ctx context.Context) error {
	now := s.deps.Now()
	created, err := s.deps.Store.CreateMonthlyPartitions(ctx, models.MonthStart(now, 0), partitionMonthsAhead+1)
	if err != nil {
		return err
	}
	// Nothing reads before the window, so a month is dropped once all of it has left the window.
	dropped, err := s.deps.Store.DropPartitionsEndingBefore(ctx, models.WindowStart(now))
	if err != nil {
		return err
	}
	s.logger.Info(fmt.Sprintf("cron[secret-read-activity-prune]: Maintained partitions [created=%d] [dropped=%d]", created, dropped))
	return nil
}
