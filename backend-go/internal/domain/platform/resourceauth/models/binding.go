package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// MethodConfig is the config of a binding's method: at most one field is set,
// and none for the token method.
type MethodConfig struct {
	Aws        *AwsConfig
	Gcp        *GcpConfig
	Kubernetes *KubernetesConfig
}

// BindingRecord is the stored form of a binding with its method's config.
type BindingRecord struct {
	ID        string
	Resource  ResourceRef
	Method    MethodType
	Config    MethodConfig
	CreatedAt time.Time
	UpdatedAt time.Time
}

// Binding is how one gateway, relay, KMIP server or Agent Vault proxy proves
// who it is when it enrolls. Exactly one method is current; switching
// replaces its config.
type Binding struct {
	rec BindingRecord
}

func assertConfigMatches(method MethodType, config MethodConfig) error {
	set := 0
	for _, present := range []bool{config.Aws != nil, config.Gcp != nil, config.Kubernetes != nil} {
		if present {
			set++
		}
	}
	matches := false
	switch method {
	case MethodAws:
		matches = set == 1 && config.Aws != nil
	case MethodGcp:
		matches = set == 1 && config.Gcp != nil
	case MethodKubernetes:
		matches = set == 1 && config.Kubernetes != nil
	case MethodToken:
		matches = set == 0
	case MethodIdentity:
	}
	if !matches {
		return errutil.BadRequest("The %s auth method does not match the config provided", method)
	}
	return nil
}

func NewBinding(resource ResourceRef, method MethodType, config MethodConfig, now time.Time) (*Binding, error) {
	if err := assertConfigMatches(method, config); err != nil {
		return nil, err
	}
	return &Binding{rec: BindingRecord{
		ID: uuid.NewString(), Resource: resource, Method: method, Config: config, CreatedAt: now, UpdatedAt: now,
	}}, nil
}

// RestoreBinding trusts stored data. A binding whose config row is missing
// restores with no config; the view and login refuse it. A config of another
// method is dropped.
func RestoreBinding(rec *BindingRecord) *Binding {
	b := &Binding{rec: *rec}
	config := MethodConfig{}
	switch rec.Method {
	case MethodAws:
		config.Aws = rec.Config.Aws
	case MethodGcp:
		config.Gcp = rec.Config.Gcp
	case MethodKubernetes:
		config.Kubernetes = rec.Config.Kubernetes
	case MethodToken, MethodIdentity:
	}
	b.rec.Config = config
	return b
}

func (b *Binding) Record() BindingRecord { return b.rec }
func (b *Binding) ID() string            { return b.rec.ID }
func (b *Binding) Resource() ResourceRef { return b.rec.Resource }
func (b *Binding) Method() MethodType    { return b.rec.Method }
func (b *Binding) Config() MethodConfig  { return b.rec.Config }

// AcceptsEnrollmentTokens reports whether tokens may be minted for the binding.
func (b *Binding) AcceptsEnrollmentTokens() bool { return b != nil && b.rec.Method == MethodToken }

// ChangeMethod switches the binding to method with its config.
func (b *Binding) ChangeMethod(method MethodType, config MethodConfig, now time.Time) error {
	if err := assertConfigMatches(method, config); err != nil {
		return err
	}
	b.rec.Method = method
	b.rec.Config = config
	b.rec.UpdatedAt = now
	return nil
}
