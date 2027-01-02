// Package service ports assume-privilege-service.ts.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/assumeprivilege/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Ability answers the two assume-privilege permission questions for one
// actor in one project.
type Ability interface {
	// CanAssumeMember checks Member.AssumePrivileges; userEmail is empty for
	// the check made before the target is known to be a project member.
	CanAssumeMember(userEmail string) bool
	CanAssumeIdentity(identityID string) bool
}

// ProjectActor is an actor whose project permission is resolved.
type ProjectActor struct {
	Type       auth.ActorType
	ID         uuid.UUID
	OrgID      uuid.UUID
	AuthMethod auth.ActorAuthMethod
}

// Permission resolves an actor's permission in a project. It fails when the
// actor is not a member of the project.
type Permission interface {
	ProjectAbility(ctx context.Context, actor ProjectActor, projectID string) (Ability, error)
}

// Actors reads the display fields of users and identities. Each lookup
// returns found=false when the row is absent.
type Actors interface {
	FindUser(ctx context.Context, id uuid.UUID) (email, username string, found bool, err error)
	FindIdentityName(ctx context.Context, id uuid.UUID) (name string, found bool, err error)
}

type Deps struct {
	AuthSecret string
	Permission Permission
	Actors     Actors
}

type Service struct {
	logger     *slog.Logger
	authSecret []byte
	permission Permission
	actors     Actors
	now        func() time.Time
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{
		logger:     logger.With(slog.String("service", "assumeprivilege")),
		authSecret: []byte(deps.AuthSecret),
		permission: deps.Permission,
		actors:     deps.Actors,
		now:        time.Now,
	}
}

type sessionClaims struct {
	jwt.RegisteredClaims
	TokenVersionID string `json:"tokenVersionId"`
	ActorType      string `json:"actorType"`
	ActorID        string `json:"actorId"`
	ProjectID      string `json:"projectId"`
	RequesterID    string `json:"requesterId"`
}

type AssumeInput struct {
	TargetActorType auth.ActorType
	TargetActorID   string
	ProjectID       string
}

type AssumeResult struct {
	ActorType             auth.ActorType
	ActorID               string
	ProjectID             string
	AssumePrivilegesToken string
}

func permissionDenied(subject string) error {
	return errutil.Forbidden("You are not allowed to assume-privileges on %s", subject).WithName("PermissionDenied")
}

// AssumeProjectPrivileges signs a one-hour session token letting the actor
// act as the target in the project. Order matters for 403 vs 404: the
// requester's permission, then the target's project membership, then, for a
// user target, the email-conditioned permission.
func (s *Service) AssumeProjectPrivileges(ctx context.Context, actor *auth.Identity, in AssumeInput) (*AssumeResult, error) {
	requester := ProjectActor{Type: actor.Actor, ID: actor.ActorID, OrgID: actor.OrgID, AuthMethod: actor.AuthMethod}
	ability, err := s.permission.ProjectAbility(ctx, requester, in.ProjectID)
	if err != nil {
		return nil, err
	}
	isUserTarget := in.TargetActorType == auth.ActorTypeUser
	if isUserTarget {
		if !ability.CanAssumeMember("") {
			return nil, permissionDenied("member")
		}
	} else if !ability.CanAssumeIdentity(in.TargetActorID) {
		return nil, permissionDenied("identity")
	}

	targetID, err := uuid.Parse(in.TargetActorID)
	if err != nil {
		return nil, errutil.BadRequest("Invalid actor ID").WithErrf("AssumeProjectPrivileges(actorId=%s): %w", in.TargetActorID, err)
	}
	target := ProjectActor{Type: in.TargetActorType, ID: targetID, OrgID: actor.OrgID}
	if isUserTarget {
		// A user target is held to the org's sign-in policy with the requester's sign-in method.
		target.AuthMethod = actor.AuthMethod
	}
	if _, err := s.permission.ProjectAbility(ctx, target, in.ProjectID); err != nil {
		return nil, err
	}

	if isUserTarget {
		email, _, _, err := s.actors.FindUser(ctx, targetID)
		if err != nil {
			return nil, err
		}
		if !ability.CanAssumeMember(email) {
			return nil, permissionDenied("member")
		}
	}

	now := s.now()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, sessionClaims{
		RegisteredClaims: jwt.RegisteredClaims{IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(now.Add(models.SessionDuration))},
		TokenVersionID:   actor.TokenVersionID.String(),
		ActorType:        string(in.TargetActorType),
		ActorID:          in.TargetActorID,
		ProjectID:        in.ProjectID,
		RequesterID:      actor.ActorID.String(),
	}).SignedString(s.authSecret)
	if err != nil {
		return nil, errutil.InternalServer("Failed to create assume privilege token").WithErrf("AssumeProjectPrivileges: %w", err)
	}
	return &AssumeResult{ActorType: in.TargetActorType, ActorID: in.TargetActorID, ProjectID: in.ProjectID, AssumePrivilegesToken: token}, nil
}

// VerifyAssumePrivilegeToken checks a session cookie against the session
// that presents it: it must have been issued to the same login session, and
// the requester must still be allowed to assume the target.
func (s *Service) VerifyAssumePrivilegeToken(ctx context.Context, token string, tokenVersionID uuid.UUID, authMethod auth.ActorAuthMethod, orgID uuid.UUID) (*auth.AssumedPrivilegeDetails, error) {
	claims := &sessionClaims{}
	_, err := jwt.ParseWithClaims(token, claims, func(t *jwt.Token) (any, error) {
		if t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("unexpected signing method: %v", t.Header["alg"])
		}
		return s.authSecret, nil
	})
	if err != nil {
		return nil, errutil.Forbidden("%s", err.Error()).WithName("TokenError").WithErrf("VerifyAssumePrivilegeToken: %w", err)
	}
	if claims.TokenVersionID != tokenVersionID.String() {
		return nil, errutil.Forbidden("Invalid token version")
	}
	requesterID, err := uuid.Parse(claims.RequesterID)
	if err != nil {
		return nil, errutil.Unauthorized("Invalid requester ID in token")
	}
	actorID, err := uuid.Parse(claims.ActorID)
	if err != nil {
		return nil, errutil.Unauthorized("Invalid actor ID in token")
	}

	requester := ProjectActor{Type: auth.ActorTypeUser, ID: requesterID, OrgID: orgID, AuthMethod: authMethod}
	ability, err := s.permission.ProjectAbility(ctx, requester, claims.ProjectID)
	if err != nil {
		return nil, err
	}

	actorType := auth.ActorType(claims.ActorType)
	var actorName string
	if actorType == auth.ActorTypeUser {
		email, username, _, err := s.actors.FindUser(ctx, actorID)
		if err != nil {
			return nil, err
		}
		if !ability.CanAssumeMember(email) {
			return nil, permissionDenied("member")
		}
		actorName = username
	} else {
		if !ability.CanAssumeIdentity(claims.ActorID) {
			return nil, permissionDenied("identity")
		}
		if actorName, _, err = s.actors.FindIdentityName(ctx, actorID); err != nil {
			return nil, err
		}
	}

	return &auth.AssumedPrivilegeDetails{
		TokenVersionID: tokenVersionID,
		ProjectID:      claims.ProjectID,
		RequesterID:    requesterID,
		ActorType:      actorType,
		ActorID:        actorID,
		ActorName:      actorName,
	}, nil
}
