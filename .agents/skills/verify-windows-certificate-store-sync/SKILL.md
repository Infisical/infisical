---
name: verify-windows-certificate-store-sync
description: Check a change to the Windows Certificate Store certificate sync against its record-keeping guarantee, across every order of syncs, failed installs, renewals, removals and settings changes. Use whenever a change touches backend/src/services/pki-sync/windows-certificate-store/ (the -fns.ts, -script.ts or -schemas.ts files), the shape of pki_syncs.destinationState, or how pki-sync-queue.ts, pki-sync-certificate-map-fns.ts or addRenewedCertificateToSyncs feed that sync.
---

# Verify the Windows Certificate Store sync's record

The sync remembers what it put on a Windows server in `pki_syncs.destinationState` (`installed`, `bindings`, `keyAccess`). Cleanup, removal and key access revocation act only on what that record names. So the record is the promise:

1. **Every certificate the sync left in the store is in `installed`.** If one drops out, its private key stays on the customer's server and no later sync or removal ever deletes it.
2. **Every account the sync gave Read on a private key still in the store is in `keyAccess`.** If one drops out, that account keeps reading the key after an admin takes it out of the settings, and nothing takes it back.
3. **A certificate IIS set that the sync replaced on a binding is back on that binding, or named as the binding's `previous` in `bindings`.** If it drops out, taking the binding out of the sync leaves the site on the sync's certificate, or with none, and its own certificate is never put back.
4. **A site the sync never managed keeps HTTPS.** Releasing a binding never clears an HTTP.sys entry another IIS site still uses.
5. **A binding taken out of the sync stops serving the sync's certificate when the sync knows its entry was empty.** If the release leaves it, the site keeps serving the sync's certificate after the sync let it go, and the copy can never be deleted because a binding still uses it. An entry whose first run never reported back is exempt: the sync can't know what it held, so it leaves it.

Ordinary tests check the orders someone thought of. This check runs the real `syncCertificates` and `removeCertificates` through every order of events up to a bound.

## What is checked, and how

`backend/src/services/pki-sync/windows-certificate-store/windows-certificate-store-pki-sync-record.verify.test.ts` is a bounded exhaustive explorer, written as a Vitest test. No TypeScript verifier or model checker runs on this code, and the question is about the order of events, so the check drives the real functions instead of a hand model of them. It:

- starts from one linked certificate (`a`) and a server where one other site, Blog, serves a certificate IIS set (`FOREIGN`) on `*:443` without SNI, the same HTTP.sys entry as the first binding setting;
- applies every enabled entry of `ACTIONS`, to every state reached, `DEPTH` steps deep (6 by default), skipping states it has seen;
- checks every entry of `INVARIANTS` after each step.

The actions are: a sync (clean, or with one fault), removing a certificate from the sync (clean, or with one fault), renewing `a` as `b`, revoking `a`, adding a second certificate `c`, adding `e` (an ECDSA certificate the sync can never install), switching between four IIS binding settings (option 3 lists Shop's binding and Blog's own binding together on Blog's `*:443` entry), switching key access between none and one account, and turning on **Remove certificates**. The faults are: an install that stops on an unknown account after the import (it reports its result, with no key access given), an install whose binding swap fails after key access was given (it reports its result and the accounts it gave Read), an install or cleanup whose result is lost after it ran on the server, and a store that refuses a delete. A reported failure reaches the code as a non-zero exit with the result on stdout, as the install script's `finally` block writes it.

Only the Windows side is simulated: `simulateInstall` and `simulateRemove` stand in for `INSTALL_STEPS` and `REMOVE_STEPS` in `windows-certificate-store-pki-sync-script.ts`. The database is three in-memory tables behind the same DAL calls the code makes. `TWorld.displaced` lists the HTTP.sys entries on which a run that reported back replaced a certificate the sync didn't install; invariant 3 reads it. `TWorld.wasEmpty` lists the entries that held nothing before a run that reported back; invariant 5 reads it.

## Run it

Quick, on the host (about 6 seconds):

```bash
cd backend && npx vitest run -c vitest.unit.config.mts src/services/pki-sync/windows-certificate-store/windows-certificate-store-pki-sync-record.verify.test.ts
```

Deeper, for a change to the covered code (about 140 seconds, 166,237 states at the sync commit; it needs more than the default heap):

```bash
cd backend && NODE_OPTIONS=--max-old-space-size=8192 STORE_SYNC_VERIFY_DEPTH=8 npx vitest run -c vitest.unit.config.mts src/services/pki-sync/windows-certificate-store/windows-certificate-store-pki-sync-record.verify.test.ts
```

In the image CI uses: `make test-api-unit SPEC=windows-certificate-store-pki-sync-record` from the repository root. The file matches `src/**/*.test.ts`, so it also runs at depth 6 in every unit run.

A pass prints `... states explored to depth N` (25,305 at depth 6 at the sync commit). If that number is 1 or tiny, the explorer is not exploring: treat it as a failure of the check.

## Read a failure

A failure prints, per broken invariant, what is wrong and the shortest list of steps that gets there:

```
[every certificate the sync left in the store is in its record] certificate a is in the store but not in the record
  after: 1. sync; 2. remove a from the sync (undeletable)
```

Read it as a story on a real server: the sync ran, then removing `a` hit a store that refused the delete, and afterwards `a` is still in the store with nothing in the record naming it.

Decide which of three things it is, in this order:

1. **The simulation no longer matches the script.** You changed `INSTALL_STEPS`, `REMOVE_STEPS`, the script's input or its result fields, and `simulateInstall` or `simulateRemove` still behaves the old way. Compare them line by line. Fix the simulation, and say in your report that you did.
2. **The change meant to alter the guarantee.** For example a new field in the record. Update `INVARIANTS`, `TWorld` or `ACTIONS` to state the new rule, and tell the user in plain words what the guarantee is now. Never loosen an invariant only to get a pass.
3. **Otherwise it is a real bug.** Report the steps in the product's words, with the function that drops the entry. Do not edit the check to hide it, and do not fix product code the user did not ask you to fix.

## Keep it true to the code

Coverage record. Each row is what the check exercises or assumes.

| Part of the check | Code it stands for |
|---|---|
| The sync and removal actions | `syncCertificates`, `removeCertificates`, `planInstalledCleanup`, `planBindingRelease`, `recordConfiguredBindings`, `replacedThumbprints`, `readDestinationState`, `uniqueInstalled`, `intermediateCertificates` in `windows-certificate-store-pki-sync-fns.ts` (real code, not modeled) |
| `simulateInstall` | `INSTALL_STEPS` in `windows-certificate-store-pki-sync-script.ts`: import, key access grant and revoke (only accounts not already holding Read are granted and reported in `grantedKeyAccess`), binding swap, recording a replaced certificate the sync didn't install in `replacedForeign` and an entry that held nothing in `emptyBindings`, moving other bindings that hold a replaced certificate. Every certificate on the simulated server that the sync didn't install was set by IIS, so the preflight that refuses another program's certificate never fires |
| `simulateRemove` release | `REMOVE_STEPS`: each HTTP.sys entry is released once. An entry holding a managed certificate gets a released binding's `previous` back; with none in the store, it is cleared only if a released binding recorded `previous` or `emptyBefore` and no other IIS binding (`$usedElsewhere`) uses it |
| `pkiSyncDAL.findByDestinationAndOrgId` returning no rows | The check in `syncCertificates` that refuses a binding another sync on the same server lists |
| `e`'s private key | `isRsaKey`: the ECDSA failure path and `keepReplacedCopies` |
| `ScriptExit` and the mock's exit code 1 | `buildStoreInstallScript` wrapping `INSTALL_STEPS` in `try { } finally { REPORT }`, read back by `StoreScriptError` in `runStoreScript` |
| `simulateRemove` | `REMOVE_STEPS` in the same file: still-bound check, delete, `undeletable` |
| `mapOf` | `buildCertificateMap` in `pki-sync-certificate-map-fns.ts`: linked, active, not renewed |
| `renew a as b` | `addRenewedCertificateToSyncs` in `pki-sync-utils.ts` |
| The `remove` action's arguments | `$handleRemoveCertificatesJob` in `pki-sync-queue.ts` with `certificateIdsToRemove` |
| `isActive` | `findActiveCertificatesByIds` in `services/certificate/certificate-dal.ts` |
| One action is one indivisible step | `PkiSyncLock(syncId)` in `pki-sync-queue.ts`, which lets one job run per sync |

**Sync commit: `824b3d013d676a3c535255bfd600bd131e89fccc`.** The check was last confirmed to describe the code at this commit.

Before relying on a pass, run `git diff 824b3d013d676a3c535255bfd600bd131e89fccc -- backend/src/services/pki-sync/windows-certificate-store backend/src/services/pki-sync/pki-sync-certificate-map-fns.ts backend/src/services/pki-sync/pki-sync-utils.ts backend/src/services/pki-sync/pki-sync-queue.ts`. If a row's code changed, reread it against the check and update the check where they differ. Move the sync commit forward only after that, and only to a commit you checked.

When you change the check, prove it can still fail: apply one of these to `windows-certificate-store-pki-sync-fns.ts`, see the named invariant fail, then `git checkout` the file.

- In `syncCertificates`, change `[...current, ...attempted, ...state.installed]` to `[...current, ...state.installed]`: invariant 1 fails after `sync (installAfterImport)`.
- In `syncCertificates`, change the `keyAccess` line to `const keyAccess = accounts;`: invariant 2 fails in 4 steps.
- In `removeCertificates`, filter the saved `installed` by `retireKeys` in place of `deletedKeys`: invariant 1 fails after `sync; remove a from the sync (undeletable)`.
- In `syncCertificates`'s catch, change `(report ? report.grantedKeyAccess : accounts).forEach` to `([] as string[]).forEach`: invariant 2 fails after `set key access accounts to option 1; sync (swapRefused)`.
- In `recordConfiguredBindings`, change `...(replaced ? { previous: replaced } : {})` to `...({})`: invariant 3 fails after `set IIS bindings to option 1; sync`.
- In `buildStoreRemoveScript` (`windows-certificate-store-pki-sync-script.ts`), change `previous: binding.previous ?? null` to `previous: null`: invariant 3 fails after `set IIS bindings to option 1; sync; set IIS bindings to option 0; sync`.
- In `recordConfiguredBindings`, change the `emptyBefore` line to `const emptyBefore = false;`: invariant 5 fails after `set IIS bindings to option 2; sync; set IIS bindings to option 0; sync`.
- In `recordConfiguredBindings`, change the `emptyBefore` line to `const emptyBefore = true;`: invariant 4 fails after `set IIS bindings to option 3; sync (installLost); sync; set IIS bindings to option 0; sync`.

`simulateRemove` mirrors the release loop in `REMOVE_STEPS`, which acts once per HTTP.sys entry. Releasing per binding in it (take `previous` only from the last binding released) fails invariant 3 after `set IIS bindings to option 1; sync; set IIS bindings to option 3; sync; set IIS bindings to option 0; sync`. When you change that loop in the script, change `simulateRemove` the same way.

## What a pass does not cover

- The PowerShell itself. That a certificate a binding serves is never deleted, that a failed swap is rolled back, and that the `.pfx` password file is removed are properties of the script, checked only on a real Windows server.
- Orders longer than the depth, more than four certificates, more than one store, more than two bindings in one setting, and shared HTTP.sys entries other than Blog's.
- An SSL entry another program set (not IIS), which the preflight refuses and release leaves alone; another sync listing the same binding; and settings too long for one command. The unit tests and the live check cover these.
- Whether a certificate that can never install stops cleanup of the others. Keeping or deleting a copy changes no record entry, so the check passes with `keepReplacedCopies` removed; the unit tests and the live check cover it.
- An admin changing IIS, the store or key permissions by hand between runs.
- Two jobs for one sync running at once, or a job that outlives `PKI_SYNC_LOCK_TTL_MS`. The check assumes the lock holds.
- A database write that fails part way through a run.
- The `bindings` part of the record other than `previous`, and whether cleanup ever finishes (the check proves nothing is forgotten, not that everything is eventually deleted).

## Live check against a real Windows server

The checks above never run PowerShell. A second check drives the real sync on a real Windows server: an HTTP client that goes only through Infisical's API on a local stack, reads the server with a read-only probe that Infisical runs over the Gateway (`POST /api/v1/cert-manager/syncs/windows-certificate-store/test-health-check`, 1,000 characters of output), and reads `pki_syncs.destinationState` from Postgres. It has one attack per review finding on Infisical/infisical#10227, plus two for the takeover rules (another sync on the same slot, and WinRM's own slot on port 5986), and a walk that covers every transition of an abstract model (84 states, 636 transitions over bindings, key access, Remove certificates, renew, revoke, link, unlink and Remove Certificates), checking after every step:

- the two record invariants above, on the real store and key ACLs;
- a site the sync never managed keeps HTTPS;
- an update changes only the options it sent;
- after a run that succeeded, every listed binding serves the sync's certificate, and the server holds its intermediate;
- a failed run never takes HTTPS away;
- a certificate that can never install does not stop cleanup;
- after Remove Certificates, a certificate is deleted or still linked;
- settings the API accepts can sync, and a run stays inside the Gateway's 90 seconds.

It uses only `fv-*` IIS sites and ports 28443 to 28446. Its home and the stack and VM it targets are Dawson's: ask before running it.
