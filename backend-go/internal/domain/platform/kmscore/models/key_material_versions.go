package models

import (
	"errors"
	"sort"
)

// ErrCiphertextUndecryptable means no version of a KMS key could decrypt a
// ciphertext. It fails because of the ciphertext, not the stored material, so
// callers decrypting stored data answer 500 and a route decrypting caller
// input (CMEK) maps it to a 400.
var ErrCiphertextUndecryptable = errors.New("No version of the KMS key could decrypt the ciphertext") //nolint:staticcheck // message matches the TS error

// KeyMaterialVersions decrypts with the current material of a key and the
// versions a rotation archived.
type KeyMaterialVersions struct {
	rootKey  *RootKey
	current  *InternalKeyMaterial
	archived []*KeyVersion
	// hasArchived is false until the archived versions were loaded, even if there are none.
	hasArchived bool
	// opened caches unwrapped material by version number, so each is unwrapped once.
	opened map[int]*KeyMaterial
}

func newKeyMaterialVersions(rootKey *RootKey, current *InternalKeyMaterial, archived []*KeyVersion) *KeyMaterialVersions {
	return &KeyMaterialVersions{
		rootKey: rootKey, current: current, archived: archived, hasArchived: archived != nil, opened: map[int]*KeyMaterial{},
	}
}

func (v *KeyMaterialVersions) HasArchived() bool { return v.hasArchived }

// SetArchived supplies the archived versions; pass an empty non-nil slice when there are none.
func (v *KeyMaterialVersions) SetArchived(archived []*KeyVersion) {
	v.archived = archived
	v.hasArchived = true
}

type versionSource struct {
	version      int
	encryptedKey []byte
	// isCurrent keeps the current material apart from an archived row that carries the same number.
	isCurrent bool
}

// candidates puts the version the ciphertext names first. Current comes right
// after it since it also covers rotated material re-imported as version 1.
func (v *KeyMaterialVersions) candidates(named uint32) []versionSource {
	archived := append([]*KeyVersion(nil), v.archived...)
	sort.SliceStable(archived, func(i, j int) bool { return archived[i].Version > archived[j].Version })
	ordered := []versionSource{{version: v.current.Version, encryptedKey: v.current.EncryptedKey, isCurrent: true}}
	for _, a := range archived {
		ordered = append(ordered, versionSource{version: a.Version, encryptedKey: a.EncryptedKey})
	}
	if named == 0 {
		return ordered
	}
	for i, source := range ordered {
		if source.version == int(named) {
			if i == 0 {
				return ordered
			}
			reordered := []versionSource{source}
			reordered = append(reordered, ordered[:i]...)
			return append(reordered, ordered[i+1:]...)
		}
	}
	return ordered
}

func (v *KeyMaterialVersions) material(source versionSource) (*KeyMaterial, error) {
	cacheKey := source.version
	if !source.isCurrent {
		cacheKey = -source.version
	}
	if known, ok := v.opened[cacheKey]; ok {
		return known, nil
	}
	plain, err := v.rootKey.Decrypt(source.encryptedKey)
	if err != nil {
		return nil, externalSystem("Failed to open KMS key material").WithErrf("keyMaterialVersions.material(version=%d): %w", source.version, err)
	}
	opened := RestoreKeyMaterial(plain, KeyUsageEncryptDecrypt, v.current.Algorithm)
	v.opened[cacheKey] = opened
	return opened, nil
}

// TryDecrypt returns ok=false when no loaded version authenticates the
// ciphertext. An unwrap failure is not a miss: it means the stored material is
// damaged, so it is returned as an error.
func (v *KeyMaterialVersions) TryDecrypt(ciphertext Ciphertext) (plain []byte, ok bool, err error) {
	for _, source := range v.candidates(ciphertext.KeyVersion) {
		material, err := v.material(source)
		if err != nil {
			return nil, false, err
		}
		if plain, err := material.Decrypt(ciphertext.CipherText); err == nil {
			return plain, true, nil
		}
	}
	return nil, false, nil
}

// Decrypt fails with ErrCiphertextUndecryptable when no version opens the ciphertext.
func (v *KeyMaterialVersions) Decrypt(ciphertext Ciphertext) ([]byte, error) {
	plain, ok, err := v.TryDecrypt(ciphertext)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrCiphertextUndecryptable
	}
	return plain, nil
}
