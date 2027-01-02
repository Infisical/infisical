package service

import (
	"context"
	"errors"
	mfamodels "github.com/infisical/api/internal/domain/platform/mfa/models"
	mfaservice "github.com/infisical/api/internal/domain/platform/mfa/service"
	"time"

	"github.com/infisical/api/internal/domain/platform/signin/models"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	sessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ForeignSsoSessionErrorName marks a session another organization's identity provider issued.
const ForeignSsoSessionErrorName = "ForeignSsoSession"

type SelectedOrg struct {
	ID        string
	Name      string
	RootOrgID string
}

type OrgMembership struct {
	IsActive   bool
	IsAccepted bool
}

// RootOrgSettings are the sign-in settings of a root organization.
type RootOrgSettings struct {
	Sso models.SsoPolicy
	Mfa mfamodels.Policy
}

// SelectionSession is what the signed-in session's token carries.
type SelectionSession struct {
	AuthMethod       usermodels.AuthMethod
	IssuingRootOrgID string
}

// SelectionOrgs is what organization selection needs from Organizations and Access Control.
type SelectionOrgs interface {
	FindOrg(ctx context.Context, orgID string) (*SelectedOrg, error)
	// FindEffectiveMembership is the user's own membership or one held by a group, invitations included.
	FindEffectiveMembership(ctx context.Context, userID, orgID string) (*OrgMembership, error)
	// FindDirectMembership does not follow groups.
	FindDirectMembership(ctx context.Context, userID, orgID string) (*OrgMembership, error)
	// AssertSsoSession refuses a session the root organization's SSO enforcement does not let in.
	AssertSsoSession(ctx context.Context, user *usermodels.User, session SelectionSession, rootOrgID string) error
	FindRootOrgSettings(ctx context.Context, rootOrgID string) (*RootOrgSettings, error)
	CanBypassSso(ctx context.Context, userID, rootOrgID string) (bool, error)
	RecordGoogleSsoLogin(ctx context.Context, rootOrgID string) error
	AcceptInvitation(ctx context.Context, userID, orgID string) error
}

type SelectionUsers interface {
	FindByID(ctx context.Context, userID string, from pgtx.ReadFrom) (*usermodels.User, error)
	SaveDevices(ctx context.Context, user *usermodels.User) (*usermodels.User, error)
}

type SignInNotice struct {
	User           *usermodels.User
	OrganizationID string
	IP             string
	UserAgent      string
}

// Notices tells people about a completed sign-in by mail and in the app. A failed mail never fails the sign-in.
type Notices interface {
	NewDevice(ctx context.Context, notice SignInNotice) error
	// SsoBypass tells the organization's other admins that the user signed in past enforced SSO.
	SsoBypass(ctx context.Context, notice SignInNotice) error
}

type SelectionAuditKind int

const (
	AuditOrganizationSelected SelectionAuditKind = iota
	AuditSubOrganizationSelected
	AuditSelectionRefused
	AuditSsoBypassed
)

type SelectionAudit struct {
	Kind             SelectionAuditKind
	User             *usermodels.User
	AuthMethod       usermodels.AuthMethod
	IssuingRootOrgID string
	Org              *SelectedOrg
	MfaSatisfiedBy   mfamodels.SatisfiedBy
	IP               string
	UserAgent        string
}

type SelectionAudits interface {
	Record(ctx context.Context, audit SelectionAudit)
}

// MfaChallenges signs the MFA token a selection answers with when the organization requires MFA.
type MfaChallenges interface {
	IssueSignInChallenge(ctx context.Context, in mfaservice.SignInChallengeInput) (string, mfamodels.Method, error)
}

type SelectionDeps struct {
	Users    SelectionUsers
	Orgs     SelectionOrgs
	Sessions Sessions
	Notices  Notices
	Audits   SelectionAudits
	Mfa      MfaChallenges
	// Now is the clock; nil means time.Now.
	Now func() time.Time
}

type SelectOrganizationInput struct {
	UserAgent      string
	IP             string
	OrganizationID string
	UserID         string
	AuthMethod     usermodels.AuthMethod
	// ActorRootOrgID is the root organization the session is in now, empty before the first selection.
	ActorRootOrgID   string
	IssuingRootOrgID string
	IsMfaVerified    bool
	MfaMethod        string
	IdpMfaOrgID      string
}

// OrganizationSelection is either a signed-in session or, when MFA is required, the MFA token.
type OrganizationSelection struct {
	Access    string
	Refresh   string
	User      *usermodels.User
	Mfa       string
	MfaMethod mfamodels.Method
}

func membershipInactive() error { return errutil.Forbidden("User organization membership is inactive") }

// SelectOrganization turns a signed-in session into one for an organization: membership, SSO
// enforcement and MFA are checked, then the organization-scoped tokens are issued.
func (s *Service) SelectOrganization(ctx context.Context, in SelectOrganizationInput) (*OrganizationSelection, error) {
	deps := s.selection
	if in.UserAgent == "" {
		return nil, errutil.Unauthorized("You are not allowed to access this resource").WithName("User-Agent header is required")
	}
	user, err := deps.Users.FindByID(ctx, in.UserID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if user == nil || !user.IsAccepted() {
		return nil, errutil.BadRequest("User not found").WithName("Find user from token")
	}
	// Invitations included: the invitation is accepted once the sign-in into the organization succeeds.
	membership, err := deps.Orgs.FindEffectiveMembership(ctx, user.ID(), in.OrganizationID)
	if err != nil {
		return nil, err
	}
	if membership == nil {
		return nil, errutil.Forbidden("User does not have access to the organization with ID %s", in.OrganizationID)
	}
	selected, err := deps.Orgs.FindOrg(ctx, in.OrganizationID)
	if err != nil {
		return nil, err
	}
	if selected == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", in.OrganizationID)
	}
	isSubOrganization := selected.RootOrgID != selected.ID
	if !membership.IsActive {
		return nil, membershipInactive()
	}
	if isSubOrganization {
		root, err := deps.Orgs.FindOrg(ctx, selected.RootOrgID)
		if err != nil {
			return nil, err
		}
		if root == nil {
			return nil, errutil.BadRequest("Invalid sub-organization")
		}
		rootMembership, err := deps.Orgs.FindDirectMembership(ctx, user.ID(), selected.RootOrgID)
		if err != nil {
			return nil, err
		}
		if rootMembership == nil {
			return nil, errutil.Forbidden("User does not have access to the root organization")
		}
		if !rootMembership.IsActive {
			return nil, membershipInactive()
		}
	}
	rootOrgID := selected.RootOrgID

	session := SelectionSession{AuthMethod: in.AuthMethod, IssuingRootOrgID: in.IssuingRootOrgID}
	if err := deps.Orgs.AssertSsoSession(ctx, user, session, rootOrgID); err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) && refusal.Name == ForeignSsoSessionErrorName {
			deps.Audits.Record(ctx, SelectionAudit{
				Kind: AuditSelectionRefused, User: user, AuthMethod: in.AuthMethod, IssuingRootOrgID: in.IssuingRootOrgID,
				Org: selected, IP: in.IP, UserAgent: in.UserAgent,
			})
		}
		return nil, err
	}
	settings, err := deps.Orgs.FindRootOrgSettings(ctx, rootOrgID)
	if err != nil {
		return nil, err
	}
	if settings == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", rootOrgID)
	}
	canBypass := false
	if settings.Sso.NeedsGoogleSsoBypass(in.AuthMethod) {
		if canBypass, err = deps.Orgs.CanBypassSso(ctx, user.ID(), rootOrgID); err != nil {
			return nil, err
		}
	}
	if err := settings.Sso.AssertGoogleSsoSatisfied(in.AuthMethod, canBypass); err != nil {
		return nil, err
	}
	if in.AuthMethod == usermodels.AuthMethodGoogle {
		if err := deps.Orgs.RecordGoogleSsoLogin(ctx, rootOrgID); err != nil {
			return nil, err
		}
	}
	if !isSubOrganization && !membership.IsAccepted {
		if err := deps.Orgs.AcceptInvitation(ctx, user.ID(), in.OrganizationID); err != nil {
			return nil, err
		}
	}

	mfaUser := mfamodels.PolicyUser{IsMfaEnabled: user.IsMfaEnabled(), SelectedMfaMethod: user.SelectedMfaMethod()}
	// The MFA policy belongs to the root organization, so moving between a root organization and
	// its sub-organizations is not a change of organization.
	mfaSession := mfamodels.SessionProof{
		AuthMethod: in.AuthMethod, IdpMfaOrgID: in.IdpMfaOrgID, IsMfaVerified: in.IsMfaVerified, MfaMethod: in.MfaMethod,
		HasOrgChanged: in.ActorRootOrgID != "" && in.ActorRootOrgID != rootOrgID,
	}
	if settings.Mfa.RequiresChallenge(mfaUser, mfaSession) {
		if err := user.AssertNotLockedForSignIn(s.now()); err != nil {
			return nil, err
		}
		mfa, method, err := deps.Mfa.IssueSignInChallenge(ctx, mfaservice.SignInChallengeInput{
			User: user, RootOrgID: rootOrgID, AuthMethod: string(in.AuthMethod),
			IssuingRootOrgID: in.IssuingRootOrgID, IdpMfaOrgID: in.IdpMfaOrgID, Policy: settings.Mfa,
		})
		if err != nil {
			return nil, err
		}
		return &OrganizationSelection{User: user, Mfa: mfa, MfaMethod: method}, nil
	}

	isNewDevice, err := user.RecordDevice(in.IP, in.UserAgent)
	if err != nil {
		return nil, errutil.InternalServer("Failed to record the sign-in device").WithErr(err)
	}
	if isNewDevice {
		saved, err := deps.Users.SaveDevices(ctx, user)
		if err != nil {
			return nil, err
		}
		if saved != nil {
			user = saved
		}
		notice := SignInNotice{User: user, OrganizationID: in.OrganizationID, IP: in.IP, UserAgent: in.UserAgent}
		if err := deps.Notices.NewDevice(ctx, notice); err != nil {
			return nil, err
		}
	}

	issue := &sessionservice.IssueUserTokensInput{
		UserID: user.ID(), IP: in.IP, UserAgent: in.UserAgent, AuthMethod: string(in.AuthMethod),
		OrganizationID: in.OrganizationID, IssuingRootOrgID: in.IssuingRootOrgID,
		IsMfaVerified: in.IsMfaVerified, MfaMethod: in.MfaMethod, IdpMfaOrgID: in.IdpMfaOrgID,
	}
	if isSubOrganization {
		issue.OrganizationID, issue.SubOrganizationID = rootOrgID, in.OrganizationID
	}
	tokens, err := deps.Sessions.IssueUserTokens(ctx, issue)
	if err != nil {
		return nil, err
	}

	audit := SelectionAudit{
		User: user, AuthMethod: in.AuthMethod, IssuingRootOrgID: in.IssuingRootOrgID, Org: selected,
		MfaSatisfiedBy: settings.Mfa.SatisfiedBy(mfaUser, mfaSession), IP: in.IP, UserAgent: in.UserAgent,
	}
	if settings.Sso.IsBreakGlass(in.AuthMethod, in.IssuingRootOrgID) {
		bypass := audit
		bypass.Kind = AuditSsoBypassed
		deps.Audits.Record(ctx, bypass)
		notice := SignInNotice{User: user, OrganizationID: in.OrganizationID, IP: in.IP, UserAgent: in.UserAgent}
		if err := deps.Notices.SsoBypass(ctx, notice); err != nil {
			return nil, err
		}
	}
	audit.Kind = AuditOrganizationSelected
	if isSubOrganization {
		audit.Kind = AuditSubOrganizationSelected
	}
	deps.Audits.Record(ctx, audit)
	return &OrganizationSelection{Access: tokens.Access, Refresh: tokens.Refresh, User: user}, nil
}
