package models

import "github.com/google/uuid"

// MemberType is how a session's actor is shown.
type MemberType string

const (
	MemberTypeUser            MemberType = "user"
	MemberTypeMachineIdentity MemberType = "machineIdentity"
)

// Person is a user a session belongs to or acts for: the live account, or the snapshot taken at mint once the
// account is gone (ID nil).
type Person struct {
	ID        *uuid.UUID
	Username  string
	Email     *string
	FirstName *string
	LastName  *string
}

// Actor is who holds a session. Exactly one of User and Identity is set.
type Actor struct {
	User     *Person
	Identity *IdentityActor
}

type IdentityActor struct {
	ID   *uuid.UUID
	Name string
}

// BundleRef is the access bundle a session carries: its live name, or the snapshot once it is deleted.
type BundleRef struct {
	ID   *uuid.UUID
	Name string
}

// Listing is a session with the names it is shown with.
type Listing struct {
	Session      *Session
	Actor        Actor
	OnBehalfOf   *Person
	AccessBundle *BundleRef
}

// AuditDescription names whose session it is and what it carried, since most sessions have no label.
type AuditDescription struct {
	SessionOwner        string
	AccessBundleName    *string
	OnBehalfOfUserID    *string
	OnBehalfOfUserName  *string
	OnBehalfOfUserEmail *string
}

func (l *Listing) AuditDescription() AuditDescription {
	var d AuditDescription
	if l.Actor.Identity != nil {
		d.SessionOwner = l.Actor.Identity.Name
	} else if l.Actor.User.Email != nil {
		d.SessionOwner = *l.Actor.User.Email
	} else {
		d.SessionOwner = l.Actor.User.Username
	}
	if l.AccessBundle != nil {
		name := l.AccessBundle.Name
		d.AccessBundleName = &name
	}
	if l.OnBehalfOf != nil {
		if l.OnBehalfOf.ID != nil {
			id := l.OnBehalfOf.ID.String()
			d.OnBehalfOfUserID = &id
		}
		name := l.OnBehalfOf.Username
		d.OnBehalfOfUserName = &name
		if l.OnBehalfOf.Email != nil && *l.OnBehalfOf.Email != "" {
			d.OnBehalfOfUserEmail = l.OnBehalfOf.Email
		}
	}
	return d
}

// SnapshotAuditDescription describes a session found without its listing.
func (s *Session) SnapshotAuditDescription() AuditDescription {
	owner := s.r.ActorName
	if s.r.ActorEmail != nil {
		owner = *s.r.ActorEmail
	}
	return AuditDescription{SessionOwner: owner}
}

// MetadataEntry is one key of a session's metadata, in the order it was sent.
type MetadataEntry struct {
	Key   string
	Value string
}

// LiveUser is a user's account row as joined to a session, all nil once the account is deleted.
type LiveUser struct {
	ID        *uuid.UUID
	Username  *string
	Email     *string
	FirstName *string
	LastName  *string
}

// PersonOf shows the live account while it exists, and the snapshot taken at mint once it is gone.
func PersonOf(live LiveUser, snapshotName string, snapshotEmail *string) Person {
	if live.ID != nil && live.Username != nil {
		return Person{ID: live.ID, Username: *live.Username, Email: live.Email, FirstName: live.FirstName, LastName: live.LastName}
	}
	username := snapshotName
	if snapshotEmail != nil {
		username = *snapshotEmail
	}
	var firstName *string
	if snapshotName != "" {
		firstName = &snapshotName
	}
	return Person{Username: username, Email: snapshotEmail, FirstName: firstName}
}

// ActorOf builds the session's actor. actorType is null only on rows written by a pod still on an older release
// during a rolling deploy, so the type is then inferred from the columns.
func ActorOf(r Record, user LiveUser, identityName *string) Actor {
	isIdentity := r.IdentityID != nil || (r.UserID == nil && r.ActorEmail == nil)
	if r.ActorType != nil {
		isIdentity = MemberType(*r.ActorType) == MemberTypeMachineIdentity
	}
	if isIdentity {
		name := r.ActorName
		if identityName != nil {
			name = *identityName
		}
		return Actor{Identity: &IdentityActor{ID: r.IdentityID, Name: name}}
	}
	person := PersonOf(user, r.ActorName, r.ActorEmail)
	return Actor{User: &person}
}

// OnBehalfOfOf is the user an identity's session acts for, nil for a session that acts for nobody.
func OnBehalfOfOf(r Record, live LiveUser) *Person {
	if r.OnBehalfOfUserName == nil {
		return nil
	}
	person := PersonOf(live, *r.OnBehalfOfUserName, r.OnBehalfOfUserEmail)
	return &person
}

// Refreshed is the listing with the revocation and owner links current holds, for a listing read before a write.
func (l *Listing) Refreshed(current *Session) *Listing {
	r := l.Session.r
	r.RevokedAt = current.r.RevokedAt
	r.UserID = current.r.UserID
	r.IdentityID = current.r.IdentityID
	r.OnBehalfOfUserID = current.r.OnBehalfOfUserID
	r.OauthTokenSessionID = current.r.OauthTokenSessionID
	refreshed := *l
	refreshed.Session = RestoreSession(r)
	if l.OnBehalfOf != nil {
		onBehalfOf := *l.OnBehalfOf
		onBehalfOf.ID = current.r.OnBehalfOfUserID
		refreshed.OnBehalfOf = &onBehalfOf
	}
	return &refreshed
}
