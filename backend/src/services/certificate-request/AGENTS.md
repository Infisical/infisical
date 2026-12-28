# Certificate request failures

How an approved issuance or renewal records and reports a failure. The approvals rule it follows is in the root
`AGENTS.md` (Approvals).

In `cert-request-policy-factory.ts`'s `postApprovalRoutine`, the status writes around the action (`updateById` before it,
`transitionFromPending` in its `catch`) and the renewal telemetry still run outside any guard, so they can still throw, and a throw from the `catch`'s write sends no notice.
Don't copy that part. An external CA can fail an approved certificate request later, in a background job. Jobs report
that through `updateCertificateRequestStatus`, whose two implementations (`certificate-request-service.ts`, and the
manual validation one in `certificate-authority-service.ts`) record it with `recordCertificateRequestFailure` and pass
`notifyApprovers: true`. A new job that fails a certificate request must go through one of them, or nobody who approved
the request hears about it, and must pass `failureStage: CaOperationFailureStage.AttachingIssuedCertificate` when
linking a certificate the CA already issued to its request fails, since the notice otherwise says the CA failed and a
retry issues a duplicate. A failure inside a CA module after the CA issued (storing the certificate) still reports at
the CA stage, because the main issuance queue catch can't tell it apart; that catch reports
`CaOperationFailureStage.Infisical` until the worker's own checks pass and `Ca` from then on, so keep any new check that
runs before the CA call above that switch. The ACME order sync (`checkAndSyncAcmeOrderStatus`) is an exception: it fails
an abandoned ACME issuance directly inside its transaction, and records no failure event and sends no notice.

# Retrying and resuming an issuance job

The issuance job (`certificate-issuance-queue.ts`) can run again for the same request, so every CA module follows these
rules:

- Never sleep inside the job waiting for a CA. Throw `ExternalCaPendingError`; the job moves itself to delayed and
  resumes, without using up an attempt, until the wait limit counted from `waitStartedAt`.
- Save the generated key through `onSubmitted` before the submit, and the CA's order id right after the submit
  response, before any other call that can fail. A later run resumes that order with the same key and never submits a
  second one.
- Throw `RetryableCaError` only when a retry can't place a second order: the CA never received the request
  (`isCaRequestNeverSent`), refused it (a 429 or throttle), or the resend carries an idempotency token the CA honours.
  When the request may have reached it, throw `CaOrderOutcomeUnknownError`, which fails the request for good with a
  message to check the CA. A TLS verification failure was never sent but won't pass on a retry, so return
  `caTlsVerificationError` as a plain error. Pass a hint only for something the user can fix (the AD CS connection's
  SSL Certificate, a self-hosted CA server's own certificate) and none for hosted CAs such as DigiCert and GoDaddy.
- When an order goes through the shared `request` client, set its `axios-retry` `retryCondition` from the same table
  that decides `RetryableCaError` (as `gcpCasCreateRetryCondition` does); the default resends a POST after any 5xx or
  missing answer, TLS failures included.
- Recheck what a later run depends on (request still pending, original certificate unchanged) right before each
  irreversible call, not only at the start of the run.
- The `CA_ORDER_STATE_METADATA_KEYS` in `certificate_requests.metadata` are written only by the issuance job
  (`saveExternalCaResumeState`, or `transitionToPendingValidation` and its processors for DigiCert and GoDaddy);
  `createCertificateRequest` refuses them, so a caller can't plant resume state. The key copy
  in `encryptedPrivateKey` is cleared when the request is attached, failed or rejected.
