package models

import (
	"regexp"
	"strings"
)

// Alert resource types whose alerts deleting an application cleans up.
const (
	AlertResourceApplication = "cert-manager.application"
	AlertResourceCertManager = "cert-manager"
	AlertResourcePkiSync     = "cert-manager.certificate-sync"
)

// Alert is an alert of the project as the cleanup reads it: its id and raw condition.
type Alert struct {
	ID        string
	Condition map[string]any
}

// SyncRef is a certificate sync that still exists, with its application.
type SyncRef struct {
	ID            string
	ApplicationID *string
}

var uuidPattern = regexp.MustCompile(`^(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// conditionIDs returns condition[field] lowercased, and false when the field is not a list (the alert
// is not narrowed by it).
func conditionIDs(condition map[string]any, field string) ([]string, bool) {
	list, ok := condition[field].([]any)
	if !ok {
		return nil, false
	}
	ids := []string{}
	for _, item := range list {
		if id, ok := item.(string); ok {
			ids = append(ids, strings.ToLower(id))
		}
	}
	return ids, true
}

func idSet(ids []string) map[string]bool {
	set := make(map[string]bool, len(ids))
	for _, id := range ids {
		set[strings.ToLower(id)] = true
	}
	return set
}

// alertNaming is an alert whose condition names one of the resources, with the other ids it names.
type alertNaming struct {
	alertID  string
	otherIDs []string
}

func alertsNaming(alerts []Alert, field string, resourceIDs []string) []alertNaming {
	targets := idSet(resourceIDs)
	if len(targets) == 0 {
		return nil
	}
	var namings []alertNaming
	for _, alert := range alerts {
		ids, _ := conditionIDs(alert.Condition, field)
		named := false
		var others []string
		for _, id := range ids {
			if targets[id] {
				named = true
			} else {
				others = append(others, id)
			}
		}
		if named {
			namings = append(namings, alertNaming{alertID: alert.ID, otherIDs: others})
		}
	}
	return namings
}

func uniqueUUIDs(ids []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, id := range ids {
		if !seen[id] && uuidPattern.MatchString(id) {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

// OnlyResourceCleanup finds the alerts whose condition[Field] names the deleted resource and no other
// live one. An empty list would widen an alert to the whole project, so such an alert goes with its
// last resource.
type OnlyResourceCleanup struct {
	namings []alertNaming
}

func NewOnlyResourceCleanup(alerts []Alert, field, deletedID string) OnlyResourceCleanup {
	return OnlyResourceCleanup{namings: alertsNaming(alerts, field, []string{deletedID})}
}

// OtherIDs are the other resources the alerts name, to look up which still exist.
func (c OnlyResourceCleanup) OtherIDs() []string {
	var ids []string
	for _, naming := range c.namings {
		ids = append(ids, naming.otherIDs...)
	}
	return uniqueUUIDs(ids)
}

// AlertIDs are the alerts to delete, given the other resources that still exist.
func (c OnlyResourceCleanup) AlertIDs(liveIDs []string) []string {
	live := idSet(liveIDs)
	var ids []string
	for _, naming := range c.namings {
		keep := false
		for _, id := range naming.otherIDs {
			keep = keep || live[id]
		}
		if !keep {
			ids = append(ids, naming.alertID)
		}
	}
	return ids
}

// SyncAlertCleanup finds the certificate sync alerts left with nothing to watch once applications and
// syncs are deleted (reapOrphanedPkiSyncAlerts).
type SyncAlertCleanup struct {
	affected     []Alert
	deletedApps  map[string]bool
	deletedSyncs map[string]bool
}

func NewSyncAlertCleanup(alerts []Alert, deletedApplicationIDs, deletedSyncIDs []string) SyncAlertCleanup {
	affectedIDs := map[string]bool{}
	for _, naming := range alertsNaming(alerts, "applicationIds", deletedApplicationIDs) {
		affectedIDs[naming.alertID] = true
	}
	for _, naming := range alertsNaming(alerts, "syncIds", deletedSyncIDs) {
		affectedIDs[naming.alertID] = true
	}
	var affected []Alert
	for _, alert := range alerts {
		if affectedIDs[alert.ID] {
			affected = append(affected, alert)
		}
	}
	return SyncAlertCleanup{affected: affected, deletedApps: idSet(deletedApplicationIDs), deletedSyncs: idSet(deletedSyncIDs)}
}

func (c SyncAlertCleanup) remaining(alert Alert, field string, deleted map[string]bool) ([]string, bool) {
	ids, ok := conditionIDs(alert.Condition, field)
	if !ok {
		return nil, false
	}
	remaining := []string{}
	for _, id := range ids {
		if !deleted[id] {
			remaining = append(remaining, id)
		}
	}
	return remaining, true
}

// CandidateIDs are the applications and syncs the affected alerts still name, to look up which exist.
func (c SyncAlertCleanup) CandidateIDs() (applicationIDs, syncIDs []string) {
	for _, alert := range c.affected {
		apps, _ := c.remaining(alert, "applicationIds", c.deletedApps)
		applicationIDs = append(applicationIDs, apps...)
		syncs, _ := c.remaining(alert, "syncIds", c.deletedSyncs)
		syncIDs = append(syncIDs, syncs...)
	}
	return uniqueUUIDs(applicationIDs), uniqueUUIDs(syncIDs)
}

// AlertIDs are the alerts to delete: those whose applications or syncs are all gone, or whose
// remaining syncs belong to none of their remaining applications.
func (c SyncAlertCleanup) AlertIDs(liveApplicationIDs []string, liveSyncs []SyncRef) []string {
	candidateApps, _ := c.CandidateIDs()
	appsLookedUp := len(candidateApps) > 0
	liveApps := idSet(liveApplicationIDs)
	liveSyncByID := map[string]SyncRef{}
	for _, sync := range liveSyncs {
		liveSyncByID[strings.ToLower(sync.ID)] = sync
	}
	var ids []string
	for _, alert := range c.affected {
		appIDs, hasApps := c.remaining(alert, "applicationIds", c.deletedApps)
		var surviving []string
		if hasApps {
			surviving = []string{}
			for _, id := range appIDs {
				if !appsLookedUp || liveApps[id] {
					surviving = append(surviving, id)
				}
			}
			if len(surviving) == 0 {
				ids = append(ids, alert.ID)
				continue
			}
		}
		syncIDs, hasSyncs := c.remaining(alert, "syncIds", c.deletedSyncs)
		var survivingSyncs []SyncRef
		if hasSyncs {
			for _, id := range syncIDs {
				if sync, ok := liveSyncByID[id]; ok {
					survivingSyncs = append(survivingSyncs, sync)
				}
			}
			if len(survivingSyncs) == 0 {
				ids = append(ids, alert.ID)
				continue
			}
		}
		if hasApps && hasSyncs && !syncsInApplications(survivingSyncs, surviving) {
			ids = append(ids, alert.ID)
		}
	}
	return ids
}

func syncsInApplications(syncs []SyncRef, applicationIDs []string) bool {
	apps := idSet(applicationIDs)
	for _, sync := range syncs {
		if sync.ApplicationID != nil && apps[strings.ToLower(*sync.ApplicationID)] {
			return true
		}
	}
	return false
}
