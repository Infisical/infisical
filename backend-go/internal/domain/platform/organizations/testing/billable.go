package organizationstest

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/permission"
)

type BillingActor struct {
	ID                uuid.UUID
	OrgID             uuid.UUID
	Identity          bool
	UnacceptedOrGhost bool
	OwnerProjectID    *string
	Projects          []BillingProject
}

type BillingProject struct {
	OrgID   uuid.UUID
	Type    permission.ActionProjectType
	Deleted bool
}

func (f *FakeStore) AddBillingActor(actor BillingActor) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.billingActors = append(f.billingActors, actor)
}

func (f *FakeStore) billableActors(orgID *uuid.UUID) []BillingActor {
	f.mu.Lock()
	defer f.mu.Unlock()
	inScope := func(id uuid.UUID) bool {
		view, ok := f.orgs[id]
		return ok && (orgID == nil || id == *orgID || belongsTo(view.RootOrgID, *orgID))
	}
	type actorKey struct {
		id       uuid.UUID
		identity bool
	}
	actors := map[actorKey]BillingActor{}
	for _, actor := range f.billingActors {
		if !inScope(actor.OrgID) || (!actor.Identity && actor.UnacceptedOrGhost) {
			continue
		}
		key := actorKey{id: actor.ID, identity: actor.Identity}
		if previous, ok := actors[key]; ok {
			actor.Projects = append(append([]BillingProject(nil), previous.Projects...), actor.Projects...)
		}
		actors[key] = actor
	}
	result := []BillingActor{}
	for _, actor := range actors {
		hasProject, hasCountedProject := false, false
		for _, project := range actor.Projects {
			if project.Deleted || !inScope(project.OrgID) {
				continue
			}
			hasProject = true
			if project.Type == permission.ActionProjectTypeSecretManager || project.Type == permission.ActionProjectTypeKMS {
				hasCountedProject = true
			}
		}
		if !hasProject || hasCountedProject {
			result = append(result, actor)
		}
	}
	return result
}

func (f *FakeStore) CountBillableOrgActors(_ context.Context, orgID *uuid.UUID) (models.BillableActors, error) {
	var counts models.BillableActors
	for _, actor := range f.billableActors(orgID) {
		if actor.Identity {
			counts.Identities++
		} else {
			counts.Users++
		}
	}
	return counts, nil
}

func (f *FakeStore) GetBillableIdentityOwnershipBreakdown(_ context.Context, orgID *uuid.UUID) ([]models.IdentityOwnership, error) {
	type ownershipKey struct {
		orgID      uuid.UUID
		projectID  string
		hasProject bool
	}
	counts := map[ownershipKey]int{}
	for _, actor := range f.billableActors(orgID) {
		if !actor.Identity {
			continue
		}
		key := ownershipKey{orgID: actor.OrgID}
		if actor.OwnerProjectID != nil {
			key.projectID, key.hasProject = *actor.OwnerProjectID, true
		}
		counts[key]++
	}
	result := make([]models.IdentityOwnership, 0, len(counts))
	for key, count := range counts {
		row := models.IdentityOwnership{OrgID: key.orgID, Count: count}
		if key.hasProject {
			row.ProjectID = &key.projectID
		}
		result = append(result, row)
	}
	return result, nil
}

func (f *FakeStore) LockBillableActorCount(context.Context, *uuid.UUID) error { return nil }
