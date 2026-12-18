# Dynamic secret OAuth connections

A user's OAuth tokens for an OAuth 2.0 dynamic secret that uses the authorization code grant, one row per user per
dynamic secret in `dynamic_secret_oauth_connections`.

- **Write user tokens only through `$storeUnlessDeleting`.** Deleting the dynamic secret marks it `Deleting`, then
  revokes every stored token at the provider. `$storeUnlessDeleting` holds `FOR SHARE` on the dynamic secret row and
  refuses once it is `Deleting`, so a connect or refresh that finishes during the delete can't store tokens the
  revoke never saw.
- **A pending sign-in is bound to the token URL, client ID and revocation URL it started with**, and the callback
  refuses a change. The code is exchanged at, and the tokens later revoked at, the server the user approved.
- **A user's leases share their access token**, so revoking one lease ends it in Infisical only. Tokens are revoked
  at the provider when the connection is deleted, which also ends that user's leases.
- **Without `manage-user-credentials`, a caller sees and acts on only their own connection** (`$resolveConnectionScope`).
  Leases from a connection are scoped the same way in the lease service through `config.connectionId`.
