package models

import "github.com/infisical/api/internal/platform/errutil"

// Requester is who opened a request: a user or a machine identity, with the name and email shown to approvers.
type Requester struct {
	UserID            *string
	MachineIdentityID *string
	Name              string
	Email             string
}

func UserRequester(userID, name, email string) Requester {
	return Requester{UserID: &userID, Name: name, Email: email}
}

func MachineIdentityRequester(identityID, name, email string) Requester {
	return Requester{MachineIdentityID: &identityID, Name: name, Email: email}
}

// Validate refuses a requester that names both a user and a machine identity.
func (r Requester) Validate() error {
	if r.UserID != nil && r.MachineIdentityID != nil {
		return errutil.BadRequest("A request names at most one requester: a user or a machine identity")
	}
	return nil
}

func (r Requester) IsMachineIdentity() bool { return r.MachineIdentityID != nil }

// Is reports whether the actor is this requester.
func (r Requester) Is(actorID string, isMachineIdentity bool) bool {
	if isMachineIdentity {
		return r.MachineIdentityID != nil && *r.MachineIdentityID == actorID
	}
	return r.UserID != nil && *r.UserID == actorID
}
