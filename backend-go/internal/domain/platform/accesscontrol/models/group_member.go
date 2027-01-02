package models

import (
	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// GroupMember is a user or identity in a group. A pending member is a user whose account is not
// accepted yet; the row grants access all the same, it only tells the add path not to share legacy keys.
type GroupMember struct {
	ID        uuid.UUID
	GroupID   uuid.UUID
	Actor     Actor
	IsPending bool
}

func NewGroupMember(groupID uuid.UUID, actor Actor, isPending bool) (GroupMember, error) {
	if actor.Kind == ActorGroup {
		return GroupMember{}, errutil.BadRequest("A group cannot be a member of a group")
	}
	if isPending && actor.Kind != ActorUser {
		return GroupMember{}, errutil.BadRequest("Only a user can be a pending group member")
	}
	return GroupMember{ID: uuid.New(), GroupID: groupID, Actor: actor, IsPending: isPending}, nil
}
