package auditlog

import (
	"fmt"

	"github.com/infisical/api/internal/platform/auth"
)

// ActorType is who acted, as the audit log records it.
type ActorType string

const (
	ActorTypePlatform                       ActorType = "platform"
	ActorTypeKmipClient                     ActorType = "kmipClient"
	ActorTypeUser                           ActorType = "user"
	ActorTypeService                        ActorType = "service"
	ActorTypeIdentity                       ActorType = "identity"
	ActorTypeScimClient                     ActorType = "scimClient"
	ActorTypeAcmeProfile                    ActorType = "acmeProfile"
	ActorTypeAcmeAccount                    ActorType = "acmeAccount"
	ActorTypeEstAccount                     ActorType = "estAccount"
	ActorTypeScepAccount                    ActorType = "scepAccount"
	ActorTypeMicrosoftAutoenrollmentAccount ActorType = "microsoftAutoenrollmentAccount"
	ActorTypeUnknownUser                    ActorType = "unknownUser"
	ActorTypeGateway                        ActorType = "gateway"
	ActorTypeRelay                          ActorType = "relay"
	ActorTypeKmipServer                     ActorType = "kmipServer"
	ActorTypeAgentVaultProxy                ActorType = "agentVaultProxy"
)

type UserActorMetadata struct {
	AuthMethod    string         `json:"authMethod,omitempty"`
	OAuthClientID string         `json:"oauthClientId,omitempty"`
	Email         *string        `json:"email"`
	Username      string         `json:"username"`
	UserID        string         `json:"userId"`
	Permission    map[string]any `json:"permission,omitempty"`
}

type AwsAuthDetails struct {
	AccountID    string `json:"accountId"`
	ARN          string `json:"arn"`
	UserID       string `json:"userId"`
	Partition    string `json:"partition"`
	Service      string `json:"service"`
	ResourceType string `json:"resourceType"`
	ResourceName string `json:"resourceName"`
}

type KubernetesAuthDetails struct {
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
}

type OidcAuthDetails struct {
	Claims map[string]string `json:"claims"`
}

type IdentityActorMetadata struct {
	Name       string                 `json:"name"`
	IdentityID string                 `json:"identityId"`
	AuthMethod string                 `json:"authMethod,omitempty"`
	AWS        *AwsAuthDetails        `json:"aws,omitempty"`
	Kubernetes *KubernetesAuthDetails `json:"kubernetes,omitempty"`
	OIDC       *OidcAuthDetails       `json:"oidc,omitempty"`
	Permission map[string]any         `json:"permission,omitempty"`
}

type ServiceActorMetadata struct {
	Name      string `json:"name"`
	ServiceID string `json:"serviceId"`
}

type KmipClientActorMetadata struct {
	ClientID string `json:"clientId"`
	Name     string `json:"name"`
}

// ProfileActorMetadata is the metadata of the acmeProfile, estAccount, scepAccount and
// microsoftAutoenrollmentAccount actors.
type ProfileActorMetadata struct {
	ProfileID string `json:"profileId"`
}

type AcmeAccountActorMetadata struct {
	ProfileID string `json:"profileId"`
	AccountID string `json:"accountId"`
}

type GatewayActorMetadata struct {
	GatewayID string `json:"gatewayId"`
}

type RelayActorMetadata struct {
	RelayID string `json:"relayId"`
}

type KmipServerActorMetadata struct {
	KmipServerID string `json:"kmipServerId"`
}

type AgentVaultProxyActorMetadata struct {
	AgentVaultProxyID string `json:"agentVaultProxyId"`
}

// EmptyActorMetadata is the metadata of actors that carry none (platform, scimClient, unknownUser).
type EmptyActorMetadata struct{}

// Actor is who did it. Metadata is the struct matching Type.
type Actor struct {
	Type     ActorType `json:"type"`
	Metadata any       `json:"metadata"`
}

// PlatformActor is the actor of events Infisical itself causes.
func PlatformActor() Actor { return Actor{Type: ActorTypePlatform, Metadata: EmptyActorMetadata{}} }

// UnknownUserActor is the actor of an unauthenticated request.
func UnknownUserActor() Actor {
	return Actor{Type: ActorTypeUnknownUser, Metadata: EmptyActorMetadata{}}
}

// ID is the actor's id, read from the field its type keeps it under; empty for actors without one.
func (a Actor) ID() string {
	switch m := a.Metadata.(type) {
	case UserActorMetadata:
		return m.UserID
	case IdentityActorMetadata:
		return m.IdentityID
	case KmipClientActorMetadata:
		return m.ClientID
	case ServiceActorMetadata:
		return m.ServiceID
	case ProfileActorMetadata:
		return m.ProfileID
	case AcmeAccountActorMetadata:
		return m.AccountID
	case GatewayActorMetadata:
		return m.GatewayID
	case RelayActorMetadata:
		return m.RelayID
	case KmipServerActorMetadata:
		return m.KmipServerID
	case AgentVaultProxyActorMetadata:
		return m.AgentVaultProxyID
	default:
		return ""
	}
}

// withPermission returns the actor with the permission attributes it had in the project the request
// acted in. Only users and identities carry them.
func (a Actor) withPermission(permission map[string]any) Actor {
	switch m := a.Metadata.(type) {
	case UserActorMetadata:
		m.Permission = permission
		a.Metadata = m
	case IdentityActorMetadata:
		m.Permission = permission
		a.Metadata = m
	}
	return a
}

// ActorFromIdentity builds the actor the audit log records for an authenticated request, the same
// metadata the TypeScript audit log plugin builds. A nil identity is an unauthenticated request.
func ActorFromIdentity(identity *auth.Identity) (Actor, error) {
	if identity == nil {
		return UnknownUserActor(), nil
	}
	switch ActorType(identity.Actor) {
	case ActorTypeUser:
		var email *string
		if identity.Email != "" {
			email = &identity.Email
		}
		return Actor{Type: ActorTypeUser, Metadata: UserActorMetadata{
			AuthMethod: string(identity.AuthMethod),
			Email:      email,
			Username:   identity.Username,
			UserID:     identity.ActorID.String(),
		}}, nil
	case ActorTypeIdentity:
		metadata := IdentityActorMetadata{Name: identity.Name, IdentityID: identity.ActorID.String()}
		if info := identity.IdentityAuthInfo; info != nil {
			metadata.AuthMethod = string(info.AuthMethod)
			if info.AWS != nil {
				metadata.AWS = &AwsAuthDetails{
					AccountID: info.AWS.AccountID, ARN: info.AWS.ARN, UserID: info.AWS.UserID,
					Partition: info.AWS.Partition, Service: info.AWS.Service,
					ResourceType: info.AWS.ResourceType, ResourceName: info.AWS.ResourceName,
				}
			}
			if info.Kubernetes != nil {
				metadata.Kubernetes = &KubernetesAuthDetails{Namespace: info.Kubernetes.Namespace, Name: info.Kubernetes.Name}
			}
			if info.OIDC != nil {
				metadata.OIDC = &OidcAuthDetails{Claims: info.OIDC.Claims}
			}
		}
		return Actor{Type: ActorTypeIdentity, Metadata: metadata}, nil
	case ActorTypeService:
		return Actor{Type: ActorTypeService, Metadata: ServiceActorMetadata{
			Name: identity.Name, ServiceID: identity.ActorID.String(),
		}}, nil
	case ActorTypeScimClient:
		return Actor{Type: ActorTypeScimClient, Metadata: EmptyActorMetadata{}}, nil
	case ActorTypeGateway:
		return Actor{Type: ActorTypeGateway, Metadata: GatewayActorMetadata{GatewayID: identity.ActorID.String()}}, nil
	case ActorTypeRelay:
		return Actor{Type: ActorTypeRelay, Metadata: RelayActorMetadata{RelayID: identity.ActorID.String()}}, nil
	case ActorTypeKmipServer:
		return Actor{Type: ActorTypeKmipServer, Metadata: KmipServerActorMetadata{KmipServerID: identity.ActorID.String()}}, nil
	case ActorTypeAgentVaultProxy:
		return Actor{Type: ActorTypeAgentVaultProxy, Metadata: AgentVaultProxyActorMetadata{AgentVaultProxyID: identity.ActorID.String()}}, nil
	case ActorTypePlatform:
		return PlatformActor(), nil
	default:
		return Actor{}, fmt.Errorf("audit-log: no actor for principal type [type=%s]", identity.Actor)
	}
}
