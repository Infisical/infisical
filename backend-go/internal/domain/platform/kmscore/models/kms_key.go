package models

import (
	"bytes"
	"slices"
	"time"

	"github.com/google/uuid"
)

// InternalKeyMaterial is the material of an internal key (internal_kms),
// wrapped with the root key. A rotation keeps the ID and bumps the version.
type InternalKeyMaterial struct {
	ID           uuid.UUID
	EncryptedKey []byte
	Algorithm    string
	Version      int
}

// KeyVersion is material a rotation replaced (internal_kms_key_version). It is
// never deleted, so ciphertext written under it stays readable.
type KeyVersion struct {
	ID            uuid.UUID
	InternalKmsID uuid.UUID
	EncryptedKey  []byte
	Version       int
}

// ExternalKeyConfig points a key at AWS, GCP or Azure (external_kms). The
// provider inputs are encrypted with the data key of the key's org.
type ExternalKeyConfig struct {
	ID                      uuid.UUID
	Provider                string
	EncryptedProviderInputs []byte
	// ProviderInputsVersion records the rules the inputs were saved under, see AwsProviderInputs.
	ProviderInputsVersion int
	Status                *string
	StatusDetails         *string
}

// ExternalKeyRef is what a provider client gets. The inputs are still encrypted.
type ExternalKeyRef struct {
	KmsKeyID                uuid.UUID
	OrgID                   uuid.UUID
	Provider                string
	EncryptedProviderInputs []byte
	ProviderInputsVersion   int
}

// KmsKey is one KMS key: its attributes (kms_keys) and either internal
// material or an external provider configuration.
type KmsKey struct {
	ID                   uuid.UUID
	Name                 string
	Description          *string
	OrgID                uuid.UUID
	ProjectID            *string
	KeyUsage             KeyUsage
	IsDisabled           bool
	IsReserved           bool
	IsExportable         bool
	HasDeleteProtection  bool
	IsPublicKeyPublished bool
	// KmipMetadata is the raw JSON of kms_keys.kmipMetadata, nil when unset.
	KmipMetadata []byte
	CreatedAt    time.Time
	UpdatedAt    time.Time
	Internal     *InternalKeyMaterial
	External     *ExternalKeyConfig
}

// KmsKeyDetails is what callers outside the domain see: never the material.
type KmsKeyDetails struct {
	ID                   uuid.UUID
	Name                 string
	Description          *string
	OrgID                uuid.UUID
	ProjectID            *string
	KeyUsage             KeyUsage
	IsDisabled           bool
	IsReserved           bool
	IsExportable         bool
	HasDeleteProtection  bool
	IsPublicKeyPublished bool
	KmipMetadata         []byte
	CreatedAt            time.Time
	UpdatedAt            time.Time
	IsExternal           bool
	// EncryptionAlgorithm and Version are empty and zero for an external key.
	EncryptionAlgorithm string
	Version             int
}

// NewInternalKeyInput describes an internal key to create. Nil flags take the
// defaults of a key made without saying: reserved (Infisical-managed),
// exportable, no delete protection, public key not published.
type NewInternalKeyInput struct {
	OrgID                uuid.UUID
	ProjectID            *string
	Name                 string
	Description          *string
	Material             *KeyMaterial
	IsReserved           *bool
	IsExportable         *bool
	HasDeleteProtection  *bool
	IsPublicKeyPublished *bool
	KmipMetadata         []byte
}

func valueOr(v *bool, fallback bool) bool {
	if v == nil {
		return fallback
	}
	return *v
}

func keyName(name string) (string, error) {
	if name != "" {
		return slugify(name), nil
	}
	return generatedKeyName()
}

func NewInternalKey(input NewInternalKeyInput, rootKey *RootKey) (*KmsKey, error) {
	name, err := keyName(input.Name)
	if err != nil {
		return nil, err
	}
	wrapped, err := input.Material.Wrap(rootKey)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	return &KmsKey{
		ID: uuid.New(), Name: name, Description: input.Description, OrgID: input.OrgID, ProjectID: input.ProjectID,
		KeyUsage:             input.Material.Usage,
		IsReserved:           valueOr(input.IsReserved, true),
		IsExportable:         valueOr(input.IsExportable, true),
		HasDeleteProtection:  valueOr(input.HasDeleteProtection, false),
		IsPublicKeyPublished: valueOr(input.IsPublicKeyPublished, false),
		KmipMetadata:         input.KmipMetadata,
		CreatedAt:            now, UpdatedAt: now,
		Internal: &InternalKeyMaterial{ID: uuid.New(), EncryptedKey: wrapped, Algorithm: input.Material.Algorithm, Version: 1},
	}, nil
}

// NewReservedKey makes the key an org or project gets on first use.
func NewReservedKey(orgID uuid.UUID, rootKey *RootKey) (*KmsKey, error) {
	material, err := GenerateSymmetricKeyMaterial(AlgorithmAES256GCM)
	if err != nil {
		return nil, err
	}
	return NewInternalKey(NewInternalKeyInput{OrgID: orgID, Material: material}, rootKey)
}

type NewExternalKeyInput struct {
	OrgID                   uuid.UUID
	Name                    string
	Description             *string
	Provider                string
	EncryptedProviderInputs []byte
	ProviderInputsVersion   int
}

func NewExternalKey(input NewExternalKeyInput) (*KmsKey, error) {
	name, err := keyName(input.Name)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	return &KmsKey{
		ID: uuid.New(), Name: name, Description: input.Description, OrgID: input.OrgID,
		KeyUsage: KeyUsageEncryptDecrypt, IsExportable: true, CreatedAt: now, UpdatedAt: now,
		External: &ExternalKeyConfig{
			ID: uuid.New(), Provider: input.Provider,
			EncryptedProviderInputs: input.EncryptedProviderInputs, ProviderInputsVersion: input.ProviderInputsVersion,
		},
	}, nil
}

func (k *KmsKey) IsExternal() bool { return k.External != nil }

func (k *KmsKey) IsInfisicalManaged() bool { return k.IsReserved && !k.IsExternal() }

// ExternalRef is nil for an internal key: the caller then opens it with the key itself.
func (k *KmsKey) ExternalRef() *ExternalKeyRef {
	if k.External == nil {
		return nil
	}
	return &ExternalKeyRef{
		KmsKeyID: k.ID, OrgID: k.OrgID, Provider: k.External.Provider,
		EncryptedProviderInputs: k.External.EncryptedProviderInputs, ProviderInputsVersion: k.External.ProviderInputsVersion,
	}
}

func (k *KmsKey) touch() { k.UpdatedAt = time.Now() }

func (k *KmsKey) Rename(name string) {
	k.Name = slugify(name)
	k.touch()
}

func (k *KmsKey) Describe(description *string) {
	k.Description = description
	k.touch()
}

func (k *KmsKey) SetDisabled(disabled bool) {
	k.IsDisabled = disabled
	k.touch()
}

func (k *KmsKey) SetDeleteProtection(protected bool) {
	k.HasDeleteProtection = protected
	k.touch()
}

func (k *KmsKey) SetExportable(exportable bool) {
	k.IsExportable = exportable
	k.touch()
}

func (k *KmsKey) SetPublicKeyPublished(published bool) {
	k.IsPublicKeyPublished = published
	k.touch()
}

func (k *KmsKey) SetKmipMetadata(metadata []byte) {
	k.KmipMetadata = metadata
	k.touch()
}

// HasSameProviderInputsAs reports whether both keys are external with the same stored inputs.
func (k *KmsKey) HasSameProviderInputsAs(read *KmsKey) bool {
	if k.External == nil || read == nil || read.External == nil {
		return false
	}
	return k.External.ID == read.External.ID &&
		k.External.ProviderInputsVersion == read.External.ProviderInputsVersion &&
		bytes.Equal(k.External.EncryptedProviderInputs, read.External.EncryptedProviderInputs)
}

// ReplaceProviderInputs takes the key as the caller read it before validating
// the new inputs, and refuses if the stored inputs changed since.
func (k *KmsKey) ReplaceProviderInputs(encryptedProviderInputs []byte, providerInputsVersion int, read *KmsKey) error {
	if k.External == nil {
		return ruleViolation("KMS with ID '%s' is not external", k.ID)
	}
	if !k.HasSameProviderInputsAs(read) {
		return stateConflict("This external KMS was changed while your update was being saved. Reload it and try again.")
	}
	k.External.EncryptedProviderInputs = encryptedProviderInputs
	k.External.ProviderInputsVersion = providerInputsVersion
	k.touch()
	return nil
}

// AssertInOrg answers like a missing key for another org's key, so IDs do not
// reveal which tenant owns them. An empty message takes the default.
func (k *KmsKey) AssertInOrg(orgID uuid.UUID, message string) error {
	if k.OrgID == orgID {
		return nil
	}
	if message == "" {
		message = "KMS ID does not belong in the organization."
	}
	return entityNotFound("%s", message)
}

func (k *KmsKey) AssertRotatable() error {
	switch {
	case k.IsExternal():
		return ruleViolation("Cannot rotate external KMS keys from Infisical. Rotate the key in your external provider instead.")
	case k.IsReserved:
		return ruleViolation("Reserved Infisical-managed KMS keys cannot be rotated.")
	case k.IsDisabled:
		return ruleViolation("Key is disabled")
	case k.KeyUsage == KeyUsageEncapsulateDecapsulate:
		return ruleViolation("Encapsulate/decapsulate keys cannot be rotated in place. Create a new key (requires Enterprise plan) and update your applications to use it.")
	case k.KeyUsage != KeyUsageEncryptDecrypt:
		return ruleViolation("Only encrypt-decrypt keys support rotation. To rotate a sign-verify or MAC key, create a new key and update your applications to use it.")
	}
	return nil
}

// Rotate replaces the material. Ciphertext written under the old material
// stays readable only once the caller stores the returned archived version.
func (k *KmsKey) Rotate(rootKey *RootKey) (*KeyVersion, error) {
	if err := k.AssertRotatable(); err != nil {
		return nil, err
	}
	if k.Internal == nil {
		return nil, ruleViolation("Internal KMS not found for KMS with ID '%s'", k.ID)
	}
	material, err := GenerateSymmetricKeyMaterial(k.Internal.Algorithm)
	if err != nil {
		return nil, err
	}
	wrapped, err := material.Wrap(rootKey)
	if err != nil {
		return nil, err
	}
	archived := &KeyVersion{
		ID: uuid.New(), InternalKmsID: k.Internal.ID, EncryptedKey: k.Internal.EncryptedKey, Version: k.Internal.Version,
	}
	k.Internal = &InternalKeyMaterial{
		ID: k.Internal.ID, EncryptedKey: wrapped, Algorithm: k.Internal.Algorithm, Version: k.Internal.Version + 1,
	}
	k.touch()
	return archived, nil
}

// AssertExportable refuses reserved, external and non-exportable keys. suffix
// names the key in a bulk export, where one refusal stops the whole batch.
func (k *KmsKey) AssertExportable(suffix string) error {
	switch {
	case k.IsReserved:
		return ruleViolation("Cannot get key material for reserved key%s", suffix)
	case k.IsExternal():
		return ruleViolation("Cannot get key material for external key%s", suffix)
	case !k.IsExportable:
		return ruleViolation("You are not allowed to export this key%s", suffix)
	}
	return nil
}

func (k *KmsKey) ExportMaterial(rootKey *RootKey, suffix string) ([]byte, error) {
	if err := k.AssertExportable(suffix); err != nil {
		return nil, err
	}
	material, err := k.openMaterial(rootKey)
	if err != nil {
		return nil, err
	}
	return slices.Clone(material.ExportBytes()), nil
}

func (k *KmsKey) requireInternal(allowed ...KeyUsage) (*InternalKeyMaterial, error) {
	algorithm := ""
	if k.Internal != nil {
		algorithm = k.Internal.Algorithm
	}
	if err := AssertAlgorithmFits(k.KeyUsage, algorithm, allowed...); err != nil {
		return nil, err
	}
	if k.Internal == nil {
		return nil, ruleViolation("KMS with ID '%s' has no key material", k.ID)
	}
	return k.Internal, nil
}

// openMaterial unwraps at use, so the material is not held for the life of a request.
func (k *KmsKey) openMaterial(rootKey *RootKey, allowed ...KeyUsage) (*KeyMaterial, error) {
	internal, err := k.requireInternal(allowed...)
	if err != nil {
		return nil, err
	}
	plain, err := rootKey.Decrypt(internal.EncryptedKey)
	if err != nil {
		return nil, externalSystem("Failed to open KMS key material").WithErrf("kmsKey(id=%s).openMaterial: %w", k.ID, err)
	}
	return RestoreKeyMaterial(plain, k.KeyUsage, internal.Algorithm), nil
}

// Encrypt encrypts with the current material and appends the version trailer.
func (k *KmsKey) Encrypt(rootKey *RootKey, plainText []byte) ([]byte, error) {
	material, err := k.openMaterial(rootKey, KeyUsageEncryptDecrypt)
	if err != nil {
		return nil, err
	}
	encrypted, err := material.Encrypt(plainText)
	if err != nil {
		return nil, err
	}
	return EncodeCiphertextForKey(encrypted, k.Internal.Version), nil
}

// Versions opens the key's material for decryption. archived is nil when the
// rotated-out versions were not loaded: most keys never rotate, so callers
// load them only after Decrypt misses.
func (k *KmsKey) Versions(rootKey *RootKey, archived []*KeyVersion) (*KeyMaterialVersions, error) {
	internal, err := k.requireInternal(KeyUsageEncryptDecrypt)
	if err != nil {
		return nil, err
	}
	return newKeyMaterialVersions(rootKey, internal, archived), nil
}

func (k *KmsKey) PublicKey(rootKey *RootKey) ([]byte, error) {
	material, err := k.openMaterial(rootKey, KeyUsageSignVerify, KeyUsageEncapsulateDecapsulate)
	if err != nil {
		return nil, err
	}
	return material.PublicKey()
}

func (k *KmsKey) Sign(rootKey *RootKey, data []byte, signingAlgorithm SigningAlgorithm, isDigest bool) ([]byte, error) {
	material, err := k.openMaterial(rootKey, KeyUsageSignVerify)
	if err != nil {
		return nil, err
	}
	return material.Sign(data, signingAlgorithm, isDigest)
}

func (k *KmsKey) Verify(rootKey *RootKey, data, signature []byte, signingAlgorithm SigningAlgorithm, isDigest bool) (bool, error) {
	material, err := k.openMaterial(rootKey, KeyUsageSignVerify)
	if err != nil {
		return false, err
	}
	return material.Verify(data, signature, signingAlgorithm, isDigest)
}

// GenerateMac returns the MAC and the key's HMAC algorithm.
func (k *KmsKey) GenerateMac(rootKey *RootKey, data []byte) (mac []byte, algorithm string, err error) {
	material, err := k.openMaterial(rootKey, KeyUsageGenerateVerifyMac)
	if err != nil {
		return nil, "", err
	}
	mac, err = material.GenerateMac(data)
	return mac, material.Algorithm, err
}

func (k *KmsKey) VerifyMac(rootKey *RootKey, data, mac []byte) (valid bool, algorithm string, err error) {
	material, err := k.openMaterial(rootKey, KeyUsageGenerateVerifyMac)
	if err != nil {
		return false, "", err
	}
	valid, err = material.VerifyMac(data, mac)
	return valid, material.Algorithm, err
}

// openKemMaterial runs the checks every ML-KEM operation starts with.
func (k *KmsKey) openKemMaterial(rootKey *RootKey) (*KeyMaterial, error) {
	if k.IsDisabled {
		return nil, ruleViolation("Key is disabled")
	}
	return k.openMaterial(rootKey, KeyUsageEncapsulateDecapsulate)
}

// Encapsulate returns an ML-KEM ciphertext, the shared secret it carries and the key's KEM algorithm.
func (k *KmsKey) Encapsulate(rootKey *RootKey) (ciphertext, sharedSecret []byte, algorithm string, err error) {
	material, err := k.openKemMaterial(rootKey)
	if err != nil {
		return nil, nil, "", err
	}
	ciphertext, sharedSecret, err = material.Encapsulate()
	return ciphertext, sharedSecret, material.Algorithm, err
}

func (k *KmsKey) Decapsulate(rootKey *RootKey, ciphertext []byte) (sharedSecret []byte, algorithm string, err error) {
	material, err := k.openKemMaterial(rootKey)
	if err != nil {
		return nil, "", err
	}
	sharedSecret, err = material.Decapsulate(ciphertext)
	return sharedSecret, material.Algorithm, err
}

func (k *KmsKey) WrapKey(rootKey *RootKey, plaintext []byte) (wrappedKey []byte, algorithm string, err error) {
	material, err := k.openKemMaterial(rootKey)
	if err != nil {
		return nil, "", err
	}
	wrappedKey, err = material.WrapKey(plaintext)
	return wrappedKey, material.Algorithm, err
}

// UnwrapKey fails with ErrWrappedKeyInvalid when the wrapped key was not made for this key.
func (k *KmsKey) UnwrapKey(rootKey *RootKey, wrappedKey []byte) (plaintext []byte, algorithm string, err error) {
	material, err := k.openKemMaterial(rootKey)
	if err != nil {
		return nil, "", err
	}
	plaintext, err = material.UnwrapKey(wrappedKey)
	return plaintext, material.Algorithm, err
}

func (k *KmsKey) Details() *KmsKeyDetails {
	d := &KmsKeyDetails{
		ID: k.ID, Name: k.Name, Description: k.Description, OrgID: k.OrgID, ProjectID: k.ProjectID,
		KeyUsage: k.KeyUsage, IsDisabled: k.IsDisabled, IsReserved: k.IsReserved, IsExportable: k.IsExportable,
		HasDeleteProtection: k.HasDeleteProtection, IsPublicKeyPublished: k.IsPublicKeyPublished,
		KmipMetadata: k.KmipMetadata, CreatedAt: k.CreatedAt, UpdatedAt: k.UpdatedAt, IsExternal: k.IsExternal(),
	}
	if k.Internal != nil {
		d.EncryptionAlgorithm = k.Internal.Algorithm
		d.Version = k.Internal.Version
	}
	return d
}

// Clone copies the key so a fake store never shares state with its callers.
func (k *KmsKey) Clone() *KmsKey {
	c := *k
	c.KmipMetadata = slices.Clone(k.KmipMetadata)
	if k.Internal != nil {
		internal := *k.Internal
		internal.EncryptedKey = slices.Clone(k.Internal.EncryptedKey)
		c.Internal = &internal
	}
	if k.External != nil {
		external := *k.External
		external.EncryptedProviderInputs = slices.Clone(k.External.EncryptedProviderInputs)
		c.External = &external
	}
	return &c
}
