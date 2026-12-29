# CMEK domain

A KMS project's own keys: creating, rotating, exporting and importing them, publishing a public key, and encrypting,
signing, MACs and key encapsulation with them. Owns no table: keys are KMS Core's `kms_keys`, reached only through
`TKmsKeyService`.

- **What counts as a CMEK** is `Cmek.isCmek`: not reserved, not external. Encrypt and decrypt skip that filter
  (`findKeyInOrg`, not `requireCmek`): they refuse the org's reserved keys and keys with no project as not customer
  managed, where every other operation calls them missing.
- **The permission is checked before the key's state.** `authorizeKeyAction` looks at `mustBeEnabled` last, and code that
  checks a permission itself calls `assertEnabled` after it, so nobody else learns that a key exists and is disabled.
- **Key material and key encapsulation read the primary**, because a key is often used right after it is created.
- **Audit events never hold a signature, a MAC or data**, only the key, the algorithm and whether a check passed: people
  who read audit logs may not be allowed to use the key.
- **A duplicate name** is a unique violation KMS Core lets through. This domain words it: a 400 on create and update, an
  entry in `errors` on bulk import, which never fails as a whole for one key.

## Publishing a public key (JWKS per key)

A sign-verify key can publish its public key as a JWKS at `/api/v1/kms/keys/<keyId>/jwks.json`, unauthenticated,
for verifiers such as Okta `private_key_jwt`. `kms_keys.isPublicKeyPublished` turns it on through the key's `PATCH`.

- **Publishing needs `publish-public-key`** on top of `create` or `edit`, and so does unpublishing. Only admins get it
  by default, like `export-private-key`.
- **Unpublished, disabled and missing keys all return the same 404**, as does a key in a project pending deletion,
  so the URL never confirms that a key exists.
- **The `kid` is `<keyId>:v<version>` and can never change**, because tokens already carry it. Sign-verify keys have
  one version today; when they get versioning, the same URL serves the versions still being verified, and that is
  how rotation is meant to work. RSA JWKs omit `alg`, since the key signs RS* and PS*. ML-DSA can't be published.
- **The JWKS is cached in Redis for 60 seconds** and served without rechecking the key. Every update and delete in
  `CmekKeysService` clears it, best effort, so a failed clear or a change made elsewhere shows within that TTL. The cache
  key, TTL and payload in `PublicJwksCache` are frozen, because pods of the previous release share the entries.
- KMS ECDSA signatures are DER, so an ES* JWT signed through the sign API needs its signature re-encoded as raw R||S
  before a JWKS verifier accepts it.

Test ML-KEM route changes in `e2e-test/routes/v1/kms-ml-kem.spec.ts`, because the blackbox suite can't run in FIPS mode.
