package service

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

// CertificateRead is what an actor may read of an application's certificates: every one when Unrestricted,
// else, when Allowed by the project, those Filters select.
type CertificateRead struct {
	Unrestricted bool
	Allowed      bool
	Filters      *casl.RuleFilters
}

// FilterLock serializes changes to one sync's certificate filters across instances.
type FilterLock interface {
	Lock(ctx context.Context, syncID uuid.UUID) (release func(), err error)
}

// ErrFilterLockBusy is returned by a FilterLock that could not take the lock in time.
var ErrFilterLockBusy = errors.New("pki sync filter lock busy")

type AuditEventType string

const (
	AuditLinkCertificates   AuditEventType = "pki-sync-link-certificates"
	AuditUnlinkCertificates AuditEventType = "pki-sync-unlink-certificates"
	AuditUpdate             AuditEventType = "update-pki-sync"
)

// AuditEvent is a certificate change a sync records.
type AuditEvent struct {
	Type                   AuditEventType
	Sync                   *models.Sync
	ApplicationName        *string
	Certificates           []models.CertificateRef
	RemovedFromDestination bool
	HasFilters             bool
}

type Audit interface {
	Record(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}

const (
	syncJobAttempts = 5
	syncJobBackoff  = 3 * time.Second
)

func syncJobOptions() queue.JobOptions {
	return queue.JobOptions{
		JobID: uuid.NewString(), Attempts: syncJobAttempts,
		Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: syncJobBackoff},
	}
}

type SyncCertificatesJob struct {
	SyncID string `json:"syncId"`
}

type RemoveCertificatesJob struct {
	SyncID         string   `json:"syncId"`
	CertificateIDs []string `json:"certificateIds,omitempty"`
}

func errFilterLockBusy() error {
	return errutil.BadRequest("Another change to this PKI sync's certificates is still being applied. Try again in a moment.")
}

func joinIDs(ids []uuid.UUID) string {
	parts := make([]string, 0, len(ids))
	for _, id := range ids {
		parts = append(parts, id.String())
	}
	return strings.Join(parts, ", ")
}

// certificateReadFilter is the read filter for the actor on the application's certificates; nil reads all.
func (s *Service) certificateReadFilter(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID) (store.ReadFilter, error) {
	read, err := s.deps.Permission.CertificateRead(ctx, actor, projectID, applicationID)
	if err != nil {
		return nil, err
	}
	if read.Unrestricted {
		return nil, nil
	}
	if !read.Allowed {
		return nil, errutil.Forbidden("You are not allowed to read on certificates").WithName("PermissionDenied")
	}
	if read.Filters == nil {
		return &casl.RuleFilters{}, nil
	}
	return read.Filters, nil
}

func (s *Service) findSync(ctx context.Context, id uuid.UUID) (*models.Sync, error) {
	sync, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if sync == nil {
		return nil, errutil.NotFound("PKI sync not found")
	}
	return sync, nil
}

func (s *Service) findApplication(ctx context.Context, id uuid.UUID) (*models.Application, error) {
	app, err := s.deps.Store.FindApplication(ctx, id)
	if err != nil {
		return nil, err
	}
	if app == nil {
		return nil, errutil.NotFound("Application not found")
	}
	return app, nil
}

func (s *Service) assertProfilesInApplication(ctx context.Context, filters *models.Filters, applicationID *uuid.UUID) error {
	if filters == nil || len(filters.ProfileIDs) == 0 || applicationID == nil {
		return nil
	}
	attached, err := s.deps.Store.ApplicationProfileIDs(ctx, *applicationID)
	if err != nil {
		return err
	}
	var outside []uuid.UUID
	for _, id := range filters.ProfileIDs {
		if !slices.Contains(attached, id) {
			outside = append(outside, id)
		}
	}
	if len(outside) > 0 {
		return errutil.NotFound("Certificate profiles not found in this Application: %s", joinIDs(outside))
	}
	return nil
}

// certificateDiff is what applying filters to a sync changes: matched is every certificate the filters
// select, toLink those not yet linked, toUnlink the linked ones no longer selected.
type certificateDiff struct {
	matched  []models.MatchedCertificate
	toLink   []models.MatchedCertificate
	toUnlink []models.CertificateRef
	links    []models.CertificateLink
}

func (d certificateDiff) unlinking() map[uuid.UUID]bool {
	out := make(map[uuid.UUID]bool, len(d.toUnlink))
	for _, c := range d.toUnlink {
		out[c.ID] = true
	}
	return out
}

func computeDiff(ctx context.Context, st store.Store, sync *models.Sync, filters *models.Filters) (certificateDiff, error) {
	if sync.ApplicationID == nil {
		return certificateDiff{}, nil
	}
	var diff certificateDiff
	var err error
	if filters.Any() {
		diff.matched, err = st.MatchCertificates(ctx, filters, store.MatchScope{ProjectID: sync.ProjectID, ApplicationID: *sync.ApplicationID}, nil, 0, 0)
		if err != nil {
			return diff, err
		}
	}
	if diff.links, err = st.ListLinks(ctx, sync.ID); err != nil {
		return diff, err
	}
	linked := map[uuid.UUID]bool{}
	var linkedIDs []uuid.UUID
	for _, l := range diff.links {
		if l.CertificateID != nil && !linked[*l.CertificateID] {
			linked[*l.CertificateID] = true
			linkedIDs = append(linkedIDs, *l.CertificateID)
		}
	}
	matched := map[uuid.UUID]bool{}
	for _, c := range diff.matched {
		matched[c.ID] = true
		if !linked[c.ID] {
			diff.toLink = append(diff.toLink, c)
		}
	}
	var unlinkIDs []uuid.UUID
	for _, id := range linkedIDs {
		if !matched[id] {
			unlinkIDs = append(unlinkIDs, id)
		}
	}
	if len(unlinkIDs) == 0 {
		return diff, nil
	}
	found, err := st.FindCertificates(ctx, sync.ProjectID, unlinkIDs)
	if err != nil {
		return diff, err
	}
	for _, c := range found {
		diff.toUnlink = append(diff.toUnlink, models.CertificateRef{ID: c.ID, CommonName: c.CommonName, AltNames: c.AltNames})
	}
	return diff, nil
}

// assertDiffAllowed refuses a change the destination cannot hold or would be left broken by.
func assertDiffAllowed(sync *models.Sync, diff certificateDiff) error {
	if reason := sync.CheckCertificateCount(len(diff.matched)); reason != "" {
		return errutil.BadRequest("%s", reason)
	}
	if !sync.Destination.ChecksUnlinks() {
		return nil
	}
	atDestination := len(models.UnlinkedAtDestination(diff.links, diff.unlinking()))
	if sync.Destination == models.DestWindowsCertificateStore && sync.HasIISBindings() && atDestination > 0 && len(diff.matched) > 0 {
		return errutil.NotImplemented("Checking that a remaining certificate can replace the one IIS bindings serve is not available yet")
	}
	if reason := sync.UnlinkRefusal(len(diff.matched), atDestination, false, false); reason != "" {
		return errutil.BadRequest("%s", reason)
	}
	return nil
}

// FilterPreview is what a set of filters would select for a sync or an application.
type FilterPreview struct {
	MatchedCount               int
	Certificates               []models.MatchedCertificate
	ToUnlink                   []models.CertificateRef
	ToUnlinkAtDestinationCount int
	WillRemoveFromDestination  bool
}

type PreviewInput struct {
	SyncID        *uuid.UUID
	ApplicationID *uuid.UUID
	Filters       *models.Filters
	Offset        int
	Limit         int
}

func errProvideScope() error {
	return errutil.BadRequest("Provide either pkiSyncId or applicationId.")
}

func (s *Service) PreviewFilters(ctx context.Context, actor *auth.Identity, in PreviewInput) (*FilterPreview, error) {
	if in.SyncID != nil {
		return s.previewForSync(ctx, actor, *in.SyncID, in)
	}
	if in.ApplicationID == nil {
		return nil, errProvideScope()
	}
	app, err := s.findApplication(ctx, *in.ApplicationID)
	if err != nil {
		return nil, err
	}
	if err := s.assertApplication(ctx, actor, app.ProjectID, app.ID, ActionCreate); err != nil {
		return nil, err
	}
	if err := s.assertProfilesInApplication(ctx, in.Filters, &app.ID); err != nil {
		return nil, err
	}
	empty := &FilterPreview{Certificates: []models.MatchedCertificate{}, ToUnlink: []models.CertificateRef{}}
	if !in.Filters.Any() {
		return empty, nil
	}
	read, err := s.certificateReadFilter(ctx, actor, app.ProjectID, app.ID)
	if err != nil {
		return nil, err
	}
	scope := store.MatchScope{ProjectID: app.ProjectID, ApplicationID: app.ID}
	if empty.MatchedCount, err = s.deps.Store.CountMatchingCertificates(ctx, in.Filters, scope, read); err != nil {
		return nil, err
	}
	if empty.Certificates, err = s.deps.Store.MatchCertificates(ctx, in.Filters, scope, read, in.Offset, in.Limit); err != nil {
		return nil, err
	}
	return empty, nil
}

func (s *Service) previewForSync(ctx context.Context, actor *auth.Identity, syncID uuid.UUID, in PreviewInput) (*FilterPreview, error) {
	sync, err := s.findSync(ctx, syncID)
	if err != nil {
		return nil, err
	}
	if err := s.assertSync(ctx, actor, sync, ActionEdit); err != nil {
		return nil, err
	}
	if err := s.assertProfilesInApplication(ctx, in.Filters, sync.ApplicationID); err != nil {
		return nil, err
	}
	diff, err := computeDiff(ctx, s.deps.Store, sync, in.Filters)
	if err != nil {
		return nil, err
	}
	preview := &FilterPreview{
		ToUnlink:                  nonNil(diff.toUnlink),
		WillRemoveFromDestination: sync.CanRemoveCertificates() && len(diff.toUnlink) > 0,
	}
	if sync.Destination.ChecksUnlinks() {
		preview.ToUnlinkAtDestinationCount = len(models.UnlinkedAtDestination(diff.links, diff.unlinking()))
	}
	var read store.ReadFilter
	if sync.ApplicationID != nil {
		if read, err = s.certificateReadFilter(ctx, actor, sync.ProjectID, *sync.ApplicationID); err != nil {
			return nil, err
		}
	}
	if read == nil {
		preview.MatchedCount = len(diff.matched)
		preview.Certificates = page(diff.matched, in.Offset, in.Limit)
		return preview, nil
	}
	scope := store.MatchScope{ProjectID: sync.ProjectID, ApplicationID: *sync.ApplicationID}
	if preview.MatchedCount, err = s.deps.Store.CountMatchingCertificates(ctx, in.Filters, scope, read); err != nil {
		return nil, err
	}
	if preview.Certificates, err = s.deps.Store.MatchCertificates(ctx, in.Filters, scope, read, in.Offset, in.Limit); err != nil {
		return nil, err
	}
	unlinkIDs := make([]uuid.UUID, 0, len(diff.toUnlink))
	for _, c := range diff.toUnlink {
		unlinkIDs = append(unlinkIDs, c.ID)
	}
	readable, err := s.deps.Store.ReadableCertificateIDs(ctx, sync.ProjectID, unlinkIDs, read)
	if err != nil {
		return nil, err
	}
	visible := []models.CertificateRef{}
	for _, c := range diff.toUnlink {
		if slices.Contains(readable, c.ID) {
			visible = append(visible, c)
		}
	}
	preview.ToUnlink = visible
	return preview, nil
}

func nonNil[T any](list []T) []T {
	if list == nil {
		return []T{}
	}
	return list
}

func page[T any](list []T, offset, limit int) []T {
	offset = min(offset, len(list))
	end := min(offset+limit, len(list))
	return append([]T{}, list[offset:end]...)
}

type OrderSearchInput struct {
	SyncID              *uuid.UUID
	ApplicationID       *uuid.UUID
	CertificateOrderIDs []uuid.UUID
}

func (s *Service) SearchCertificateOrders(ctx context.Context, actor *auth.Identity, in OrderSearchInput) ([]models.CertificateOrder, error) {
	var scope store.MatchScope
	if in.SyncID != nil {
		sync, err := s.findSync(ctx, *in.SyncID)
		if err != nil {
			return nil, err
		}
		if sync.ApplicationID == nil {
			return []models.CertificateOrder{}, nil
		}
		if err := s.assertApplication(ctx, actor, sync.ProjectID, *sync.ApplicationID, ActionRead); err != nil {
			return nil, err
		}
		scope = store.MatchScope{ProjectID: sync.ProjectID, ApplicationID: *sync.ApplicationID}
	} else {
		if in.ApplicationID == nil {
			return nil, errProvideScope()
		}
		app, err := s.findApplication(ctx, *in.ApplicationID)
		if err != nil {
			return nil, err
		}
		if err := s.assertApplication(ctx, actor, app.ProjectID, app.ID, ActionRead); err != nil {
			return nil, err
		}
		scope = store.MatchScope{ProjectID: app.ProjectID, ApplicationID: app.ID}
	}
	read, err := s.certificateReadFilter(ctx, actor, scope.ProjectID, scope.ApplicationID)
	if err != nil {
		return nil, err
	}
	return s.deps.Store.LatestCertificatesByOrderIDs(ctx, scope, in.CertificateOrderIDs, read)
}

// resolveOrderIDs returns the orders of the requested certificates, in request order, after checking they
// are in the sync's application. An actor is checked for read access; syncable also refuses deleted
// certificates and orders with no live certificate.
func (s *Service) resolveOrderIDs(ctx context.Context, actor *auth.Identity, sync *models.Sync, certificateIDs []uuid.UUID, syncable bool) ([]uuid.UUID, error) {
	found, err := s.deps.Store.FindCertificates(ctx, sync.ProjectID, certificateIDs)
	if err != nil {
		return nil, err
	}
	byID := make(map[uuid.UUID]models.Certificate, len(found))
	for _, c := range found {
		byID[c.ID] = c
	}
	var missing, outside []uuid.UUID
	certificates := make([]models.Certificate, 0, len(certificateIDs))
	for _, id := range certificateIDs {
		c, ok := byID[id]
		if !ok {
			missing = append(missing, id)
			continue
		}
		certificates = append(certificates, c)
		if sync.ApplicationID != nil && (c.ApplicationID == nil || *c.ApplicationID != *sync.ApplicationID) {
			outside = append(outside, id)
		}
	}
	if len(missing) > 0 {
		return nil, errutil.NotFound("Certificates not found: %s", joinIDs(missing))
	}
	if len(outside) > 0 {
		return nil, errutil.NotFound("Certificates not found in this Application: %s", joinIDs(outside))
	}
	if actor != nil && sync.ApplicationID != nil {
		read, err := s.certificateReadFilter(ctx, actor, sync.ProjectID, *sync.ApplicationID)
		if err != nil {
			return nil, err
		}
		if read != nil {
			readable, err := s.deps.Store.ReadableCertificateIDs(ctx, sync.ProjectID, certificateIDs, read)
			if err != nil {
				return nil, err
			}
			var hidden []uuid.UUID
			for _, id := range certificateIDs {
				if !slices.Contains(readable, id) {
					hidden = append(hidden, id)
				}
			}
			if len(hidden) > 0 {
				return nil, errutil.NotFound("Certificates not found: %s", joinIDs(hidden))
			}
		}
	}
	var orderIDs []uuid.UUID
	for _, c := range certificates {
		if !slices.Contains(orderIDs, c.OrderID) {
			orderIDs = append(orderIDs, c.OrderID)
		}
	}
	if !syncable {
		return orderIDs, nil
	}
	var deleted []string
	for _, c := range certificates {
		if c.DeletedAt != nil {
			deleted = append(deleted, "'"+c.DisplayName()+"'")
		}
	}
	if len(deleted) > 0 {
		return nil, errutil.BadRequest("Deleted certificates can't be synced: %s. Remove them and try again.", strings.Join(deleted, ", "))
	}
	if sync.ApplicationID == nil {
		return orderIDs, nil
	}
	live, err := s.deps.Store.MatchCertificates(ctx, &models.Filters{CertificateOrderIDs: orderIDs},
		store.MatchScope{ProjectID: sync.ProjectID, ApplicationID: *sync.ApplicationID}, nil, 0, 0)
	if err != nil {
		return nil, err
	}
	var dead []string
	for _, c := range certificates {
		if !slices.ContainsFunc(live, func(m models.MatchedCertificate) bool { return m.OrderID == c.OrderID }) {
			dead = append(dead, "'"+c.CommonName+"'")
		}
	}
	if len(dead) > 0 {
		return nil, errutil.BadRequest("Certificate orders with no active certificate cannot be synced: %s", strings.Join(dead, ", "))
	}
	return orderIDs, nil
}

// certificateChange is the outcome of rewriting a sync's certificate order list.
type certificateChange struct {
	sync            *models.Sync
	filters         *models.Filters
	linked          []models.MatchedCertificate
	unlinked        []models.CertificateRef
	atDestination   []uuid.UUID
	filtersReplaced bool
}

// rewriteCertificateOrders replaces the sync's certificate order list with next(current) and links and
// unlinks certificates to match, under the sync's filter lock.
func (s *Service) rewriteCertificateOrders(ctx context.Context, actor *auth.Identity, syncID uuid.UUID, next func(current []uuid.UUID) []uuid.UUID) (*certificateChange, error) {
	release, err := s.deps.FilterLock.Lock(ctx, syncID)
	if err != nil {
		if errors.Is(err, ErrFilterLockBusy) {
			s.logger.ErrorContext(ctx, "Failed to acquire the PKI sync filter lock", "pkiSyncId", syncID, "error", err)
			return nil, errFilterLockBusy()
		}
		return nil, err
	}
	defer release()

	change := &certificateChange{}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		sync, err := st.Syncs.FindByID(ctx, syncID)
		if err != nil {
			return err
		}
		if sync == nil {
			return errutil.NotFound("Could not find PKI sync with ID %s", syncID)
		}
		change.sync = sync
		stored, reason := sync.CertificateOrderFilter()
		if reason != "" {
			return errutil.BadRequest("%s", reason)
		}
		requested := next(stored.CertificateOrderIDs)
		if slices.Equal(stored.CertificateOrderIDs, requested) {
			return nil
		}
		nextFilters := stored
		nextFilters.CertificateOrderIDs = requested
		diff, err := computeDiff(ctx, st.Syncs, sync, &nextFilters)
		if err != nil {
			return err
		}
		if err := assertDiffAllowed(sync, diff); err != nil {
			return err
		}
		if sync.CanRemoveCertificates() {
			change.atDestination = models.UnlinkedAtDestination(diff.links, diff.unlinking())
		}
		var onlyLinked []uuid.UUID
		for _, c := range diff.toUnlink {
			if !slices.Contains(change.atDestination, c.ID) {
				onlyLinked = append(onlyLinked, c.ID)
			}
		}
		if err := st.Syncs.UpdateFilters(ctx, sync.ID, &nextFilters); err != nil {
			return err
		}
		toLink := make([]uuid.UUID, 0, len(diff.toLink))
		for _, c := range diff.toLink {
			toLink = append(toLink, c.ID)
		}
		if err := st.Syncs.AddLinks(ctx, sync.ID, toLink); err != nil {
			return err
		}
		if err := st.Syncs.RemoveLinks(ctx, sync.ID, onlyLinked); err != nil {
			return err
		}
		change.filters, change.linked, change.unlinked, change.filtersReplaced = &nextFilters, diff.toLink, diff.toUnlink, true
		return nil
	})
	if err != nil {
		return nil, err
	}
	if !change.filtersReplaced {
		return change, nil
	}
	if err := s.afterCertificateChange(ctx, actor, change); err != nil {
		return nil, err
	}
	return change, nil
}

// afterCertificateChange records the change and queues the destination work it needs.
func (s *Service) afterCertificateChange(ctx context.Context, actor *auth.Identity, change *certificateChange) error {
	sync := change.sync
	if len(change.linked) > 0 || len(change.unlinked) > 0 {
		var applicationName *string
		if sync.ApplicationID != nil {
			app, err := s.deps.Store.FindApplication(ctx, *sync.ApplicationID)
			if err != nil {
				return err
			}
			if app != nil && app.Name != "" {
				applicationName = &app.Name
			}
		}
		if len(change.linked) > 0 {
			refs := make([]models.CertificateRef, 0, len(change.linked))
			for _, c := range change.linked {
				refs = append(refs, models.CertificateRef{ID: c.ID, CommonName: c.CommonName})
			}
			if err := s.deps.Audit.Record(ctx, actor, AuditEvent{Type: AuditLinkCertificates, Sync: sync, ApplicationName: applicationName, Certificates: refs}); err != nil {
				return err
			}
		}
		if len(change.unlinked) > 0 {
			if len(change.atDestination) > 0 {
				ids := make([]string, 0, len(change.atDestination))
				for _, id := range change.atDestination {
					ids = append(ids, id.String())
				}
				if err := s.deps.Queue.Enqueue(ctx, queue.QueuePkiSync, queue.JobPkiSyncRemoveCertificates,
					RemoveCertificatesJob{SyncID: sync.ID.String(), CertificateIDs: ids}, syncJobOptions()); err != nil {
					return err
				}
			}
			if err := s.deps.Audit.Record(ctx, actor, AuditEvent{
				Type: AuditUnlinkCertificates, Sync: sync, ApplicationName: applicationName, Certificates: change.unlinked,
				RemovedFromDestination: len(change.atDestination) > 0,
			}); err != nil {
				return err
			}
		}
		if len(change.linked) > 0 && sync.IsAutoSyncEnabled {
			if err := s.deps.Queue.Enqueue(ctx, queue.QueuePkiSync, queue.JobPkiSyncSyncCertificates,
				SyncCertificatesJob{SyncID: sync.ID.String()}, syncJobOptions()); err != nil {
				return err
			}
		}
	}
	return s.deps.Audit.Record(ctx, actor, AuditEvent{Type: AuditUpdate, Sync: sync, HasFilters: change.filters.Any()})
}

func (s *Service) loadForCertificateChange(ctx context.Context, actor *auth.Identity, syncID uuid.UUID) (*models.Sync, error) {
	sync, err := s.findSync(ctx, syncID)
	if err != nil {
		return nil, err
	}
	if err := s.assertSync(ctx, actor, sync, ActionEdit); err != nil {
		return nil, err
	}
	if _, reason := sync.CertificateOrderFilter(); reason != "" {
		return nil, errutil.BadRequest("%s", reason)
	}
	return sync, nil
}

// AddCertificates adds the orders of the certificates to the sync's certificate order list and returns
// the links it made.
func (s *Service) AddCertificates(ctx context.Context, actor *auth.Identity, syncID uuid.UUID, certificateIDs []uuid.UUID) ([]models.CertificateLink, error) {
	sync, err := s.loadForCertificateChange(ctx, actor, syncID)
	if err != nil {
		return nil, err
	}
	requested, err := s.resolveOrderIDs(ctx, actor, sync, certificateIDs, true)
	if err != nil {
		return nil, err
	}
	change, err := s.rewriteCertificateOrders(ctx, actor, syncID, func(current []uuid.UUID) []uuid.UUID {
		next := slices.Clone(current)
		for _, id := range requested {
			if !slices.Contains(current, id) {
				next = append(next, id)
			}
		}
		return next
	})
	if err != nil {
		return nil, err
	}
	if len(change.linked) == 0 {
		return []models.CertificateLink{}, nil
	}
	links, err := s.deps.Store.ListLinks(ctx, syncID)
	if err != nil {
		return nil, err
	}
	added := []models.CertificateLink{}
	for _, l := range links {
		if l.CertificateID != nil && slices.ContainsFunc(change.linked, func(c models.MatchedCertificate) bool { return c.ID == *l.CertificateID }) {
			added = append(added, l)
		}
	}
	return added, nil
}

// RemoveCertificates drops the orders of the certificates from the sync's certificate order list and
// returns how many certificates it unlinked.
func (s *Service) RemoveCertificates(ctx context.Context, actor *auth.Identity, syncID uuid.UUID, certificateIDs []uuid.UUID) (int, error) {
	sync, err := s.loadForCertificateChange(ctx, actor, syncID)
	if err != nil {
		return 0, err
	}
	removing, err := s.resolveOrderIDs(ctx, nil, sync, certificateIDs, false)
	if err != nil {
		return 0, err
	}
	change, err := s.rewriteCertificateOrders(ctx, actor, syncID, func(current []uuid.UUID) []uuid.UUID {
		next := []uuid.UUID{}
		for _, id := range current {
			if !slices.Contains(removing, id) {
				next = append(next, id)
			}
		}
		return next
	})
	if err != nil {
		return 0, err
	}
	return len(change.unlinked), nil
}
