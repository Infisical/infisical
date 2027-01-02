package models

import (
	"encoding/json"
	"strings"

	"github.com/google/uuid"
)

// Alert resource types that name PKI syncs in their condition's syncIds.
const (
	SyncAlertResourceType        = "cert-manager.certificate-sync"
	ApplicationAlertResourceType = "cert-manager.application"
)

// AlertCondition is an alert whose condition may name syncs and applications.
type AlertCondition struct {
	ID        string
	Condition json.RawMessage
}

// resourceIDs is condition[field] lowercased, or nil when the field is not a list.
func (a AlertCondition) resourceIDs(field string) []string {
	var condition map[string]any
	if json.Unmarshal(a.Condition, &condition) != nil {
		return nil
	}
	raw, ok := condition[field].([]any)
	if !ok {
		return nil
	}
	ids := []string{}
	for _, v := range raw {
		if id, ok := v.(string); ok {
			ids = append(ids, strings.ToLower(id))
		}
	}
	return ids
}

func isUUIDv4(id string) bool {
	parsed, err := uuid.Parse(id)
	return err == nil && parsed.Version() == 4 && len(id) == 36
}

func without(ids []string, drop string) []string {
	out := []string{}
	for _, id := range ids {
		if id != drop {
			out = append(out, id)
		}
	}
	return out
}

// OtherSyncIDs are the UUIDs, besides deleted, that the alerts naming deleted list in syncIds: the syncs whose
// existence decides which of those alerts outlive the deletion.
func OtherSyncIDs(alerts []AlertCondition, deleted uuid.UUID) []string {
	target := strings.ToLower(deleted.String())
	seen := map[string]bool{}
	out := []string{}
	for _, a := range alerts {
		ids := a.resourceIDs("syncIds")
		if !contains(ids, target) {
			continue
		}
		for _, id := range without(ids, target) {
			if isUUIDv4(id) && !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}
	return out
}

func contains(ids []string, id string) bool {
	for _, v := range ids {
		if v == id {
			return true
		}
	}
	return false
}

// SyncAlertsOrphanedBy are the sync alerts that deleting the sync leaves watching nothing: no sync left in
// syncIds, an empty applicationIds, or no remaining sync in any of the applications they name. An alert that
// names other live syncs keeps the deleted id, which matches nothing.
func SyncAlertsOrphanedBy(alerts []AlertCondition, deleted uuid.UUID, live []*Sync) []string {
	target := strings.ToLower(deleted.String())
	liveByID := map[string]*Sync{}
	for _, s := range live {
		liveByID[strings.ToLower(s.ID.String())] = s
	}
	out := []string{}
	for _, a := range alerts {
		syncIDs := a.resourceIDs("syncIds")
		if !contains(syncIDs, target) {
			continue
		}
		appIDs := a.resourceIDs("applicationIds")
		if appIDs != nil && len(appIDs) == 0 {
			out = append(out, a.ID)
			continue
		}
		var surviving []*Sync
		for _, id := range without(syncIDs, target) {
			if s, ok := liveByID[id]; ok {
				surviving = append(surviving, s)
			}
		}
		if len(surviving) == 0 {
			out = append(out, a.ID)
			continue
		}
		if appIDs != nil && !anyInApplications(surviving, appIDs) {
			out = append(out, a.ID)
		}
	}
	return out
}

func anyInApplications(syncs []*Sync, appIDs []string) bool {
	for _, s := range syncs {
		if s.ApplicationID != nil && contains(appIDs, strings.ToLower(s.ApplicationID.String())) {
			return true
		}
	}
	return false
}

// ApplicationAlertsTargetingOnly are the application alerts whose syncIds name no live sync besides deleted,
// since an empty list would widen them to the whole application.
func ApplicationAlertsTargetingOnly(alerts []AlertCondition, deleted uuid.UUID, live []*Sync) []string {
	target := strings.ToLower(deleted.String())
	liveIDs := map[string]bool{}
	for _, s := range live {
		liveIDs[strings.ToLower(s.ID.String())] = true
	}
	out := []string{}
	for _, a := range alerts {
		ids := a.resourceIDs("syncIds")
		if !contains(ids, target) {
			continue
		}
		namesLive := false
		for _, id := range without(ids, target) {
			if liveIDs[id] {
				namesLive = true
			}
		}
		if !namesLive {
			out = append(out, a.ID)
		}
	}
	return out
}
