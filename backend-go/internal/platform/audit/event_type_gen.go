// Code generated from backend/src/domains/platform/audit-log-core/ce/models/event-type.ts; DO NOT EDIT.

package auditlog

// EventType names what happened; it is the `eventType` stored on every audit log.
type EventType string

const (
	EventTypeGetSecrets                                               EventType = "get-secrets"
	EventTypeGetSecret                                                EventType = "get-secret"
	EventTypeRevealSecret                                             EventType = "reveal-secret"
	EventTypeCreateSecret                                             EventType = "create-secret"
	EventTypeCreateSecrets                                            EventType = "create-secrets"
	EventTypeUpdateSecret                                             EventType = "update-secret"
	EventTypeUpdateSecrets                                            EventType = "update-secrets"
	EventTypeMoveSecrets                                              EventType = "move-secrets"
	EventTypeSearchSecretsByValue                                     EventType = "search-secrets-by-value"
	EventTypeDuplicateSecret                                          EventType = "duplicate-secret"
	EventTypeDeleteSecret                                             EventType = "delete-secret"
	EventTypeDeleteSecrets                                            EventType = "delete-secrets"
	EventTypeRedactSecretVersionValue                                 EventType = "redact-secret-version-value"
	EventTypeGetProjectKey                                            EventType = "get-project-key"
	EventTypeAuthorizeIntegration                                     EventType = "authorize-integration"
	EventTypeUpdateIntegrationAuth                                    EventType = "update-integration-auth"
	EventTypeUnauthorizeIntegration                                   EventType = "unauthorize-integration"
	EventTypeCreateIntegration                                        EventType = "create-integration"
	EventTypeDeleteIntegration                                        EventType = "delete-integration"
	EventTypeManualSyncIntegration                                    EventType = "manual-sync-integration"
	EventTypeAddTrustedIp                                             EventType = "add-trusted-ip"
	EventTypeUpdateTrustedIp                                          EventType = "update-trusted-ip"
	EventTypeDeleteTrustedIp                                          EventType = "delete-trusted-ip"
	EventTypeCreateServiceToken                                       EventType = "create-service-token"
	EventTypeDeleteServiceToken                                       EventType = "delete-service-token"
	EventTypeCreateSubOrganization                                    EventType = "create-sub-organization"
	EventTypeUpdateSubOrganization                                    EventType = "update-sub-organization"
	EventTypeDeleteSubOrganization                                    EventType = "delete-sub-organization"
	EventTypeJoinSubOrganization                                      EventType = "join-sub-organization"
	EventTypeCreateIdentity                                           EventType = "create-identity"
	EventTypeUpdateIdentity                                           EventType = "update-identity"
	EventTypeDeleteIdentity                                           EventType = "delete-identity"
	EventTypeUpdateUserOrgMembership                                  EventType = "update-user-org-membership"
	EventTypeDeleteUserOrgMembership                                  EventType = "delete-user-org-membership"
	EventTypeInviteOrgMembers                                         EventType = "invite-org-members"
	EventTypeCreateIdentityOrgMembership                              EventType = "create-identity-org-membership"
	EventTypeUpdateIdentityOrgMembership                              EventType = "update-identity-org-membership"
	EventTypeDeleteIdentityOrgMembership                              EventType = "delete-identity-org-membership"
	EventTypeCreateIdentityProjectMembership                          EventType = "create-identity-project-membership"
	EventTypeUpdateIdentityProjectMembership                          EventType = "update-identity-project-membership"
	EventTypeDeleteIdentityProjectMembership                          EventType = "delete-identity-project-membership"
	EventTypeMachineIdentityAuthTemplateCreate                        EventType = "machine-identity-auth-template-create"
	EventTypeMachineIdentityAuthTemplateUpdate                        EventType = "machine-identity-auth-template-update"
	EventTypeMachineIdentityAuthTemplateDelete                        EventType = "machine-identity-auth-template-delete"
	EventTypeLoginIdentityUniversalAuth                               EventType = "login-identity-universal-auth"
	EventTypeLoginIdentityUniversalAuthFailed                         EventType = "login-identity-universal-auth-failed"
	EventTypeAddIdentityUniversalAuth                                 EventType = "add-identity-universal-auth"
	EventTypeUpdateIdentityUniversalAuth                              EventType = "update-identity-universal-auth"
	EventTypeGetIdentityUniversalAuth                                 EventType = "get-identity-universal-auth"
	EventTypeRevokeIdentityUniversalAuth                              EventType = "revoke-identity-universal-auth"
	EventTypeCreateTokenIdentityTokenAuth                             EventType = "create-token-identity-token-auth"
	EventTypeUpdateTokenIdentityTokenAuth                             EventType = "update-token-identity-token-auth"
	EventTypeGetTokensIdentityTokenAuth                               EventType = "get-tokens-identity-token-auth"
	EventTypeGetTokenIdentityTokenAuth                                EventType = "get-token-identity-token-auth"
	EventTypeAddIdentityTokenAuth                                     EventType = "add-identity-token-auth"
	EventTypeUpdateIdentityTokenAuth                                  EventType = "update-identity-token-auth"
	EventTypeGetIdentityTokenAuth                                     EventType = "get-identity-token-auth"
	EventTypeRevokeIdentityTokenAuth                                  EventType = "revoke-identity-token-auth"
	EventTypeLoginIdentityKubernetesAuth                              EventType = "login-identity-kubernetes-auth"
	EventTypeLoginIdentityKubernetesAuthFailed                        EventType = "login-identity-kubernetes-auth-failed"
	EventTypeAddIdentityKubernetesAuth                                EventType = "add-identity-kubernetes-auth"
	EventTypeUpdateIdentityKubenetesAuth                              EventType = "update-identity-kubernetes-auth"
	EventTypeGetIdentityKubernetesAuth                                EventType = "get-identity-kubernetes-auth"
	EventTypeRevokeIdentityKubernetesAuth                             EventType = "revoke-identity-kubernetes-auth"
	EventTypeLoginIdentityOidcAuth                                    EventType = "login-identity-oidc-auth"
	EventTypeLoginIdentityOidcAuthFailed                              EventType = "login-identity-oidc-auth-failed"
	EventTypeAddIdentityOidcAuth                                      EventType = "add-identity-oidc-auth"
	EventTypeUpdateIdentityOidcAuth                                   EventType = "update-identity-oidc-auth"
	EventTypeGetIdentityOidcAuth                                      EventType = "get-identity-oidc-auth"
	EventTypeRevokeIdentityOidcAuth                                   EventType = "revoke-identity-oidc-auth"
	EventTypeLoginIdentityJwtAuth                                     EventType = "login-identity-jwt-auth"
	EventTypeLoginIdentityJwtAuthFailed                               EventType = "login-identity-jwt-auth-failed"
	EventTypeAddIdentityJwtAuth                                       EventType = "add-identity-jwt-auth"
	EventTypeUpdateIdentityJwtAuth                                    EventType = "update-identity-jwt-auth"
	EventTypeGetIdentityJwtAuth                                       EventType = "get-identity-jwt-auth"
	EventTypeRevokeIdentityJwtAuth                                    EventType = "revoke-identity-jwt-auth"
	EventTypeLoginIdentitySpiffeAuth                                  EventType = "login-identity-spiffe-auth"
	EventTypeLoginIdentitySpiffeAuthFailed                            EventType = "login-identity-spiffe-auth-failed"
	EventTypeAddIdentitySpiffeAuth                                    EventType = "add-identity-spiffe-auth"
	EventTypeUpdateIdentitySpiffeAuth                                 EventType = "update-identity-spiffe-auth"
	EventTypeGetIdentitySpiffeAuth                                    EventType = "get-identity-spiffe-auth"
	EventTypeRevokeIdentitySpiffeAuth                                 EventType = "revoke-identity-spiffe-auth"
	EventTypeRefreshIdentitySpiffeAuthBundle                          EventType = "refresh-identity-spiffe-auth-bundle"
	EventTypeCreateIdentityUniversalAuthClientSecret                  EventType = "create-identity-universal-auth-client-secret"
	EventTypeRevokeIdentityUniversalAuthClientSecret                  EventType = "revoke-identity-universal-auth-client-secret"
	EventTypeClearIdentityUniversalAuthLockouts                       EventType = "clear-identity-universal-auth-lockouts"
	EventTypeClearIdentityLdapAuthLockouts                            EventType = "clear-identity-ldap-auth-lockouts"
	EventTypeGetIdentityUniversalAuthClientSecrets                    EventType = "get-identity-universal-auth-client-secret"
	EventTypeGetIdentityUniversalAuthClientSecretById                 EventType = "get-identity-universal-auth-client-secret-by-id"
	EventTypeLoginIdentityGcpAuth                                     EventType = "login-identity-gcp-auth"
	EventTypeLoginIdentityGcpAuthFailed                               EventType = "login-identity-gcp-auth-failed"
	EventTypeAddIdentityGcpAuth                                       EventType = "add-identity-gcp-auth"
	EventTypeUpdateIdentityGcpAuth                                    EventType = "update-identity-gcp-auth"
	EventTypeRevokeIdentityGcpAuth                                    EventType = "revoke-identity-gcp-auth"
	EventTypeGetIdentityGcpAuth                                       EventType = "get-identity-gcp-auth"
	EventTypeLoginIdentityAlicloudAuth                                EventType = "login-identity-alicloud-auth"
	EventTypeLoginIdentityAlicloudAuthFailed                          EventType = "login-identity-alicloud-auth-failed"
	EventTypeAddIdentityAlicloudAuth                                  EventType = "add-identity-alicloud-auth"
	EventTypeUpdateIdentityAlicloudAuth                               EventType = "update-identity-alicloud-auth"
	EventTypeRevokeIdentityAlicloudAuth                               EventType = "revoke-identity-alicloud-auth"
	EventTypeGetIdentityAlicloudAuth                                  EventType = "get-identity-alicloud-auth"
	EventTypeLoginIdentityTlsCertAuth                                 EventType = "login-identity-tls-cert-auth"
	EventTypeLoginIdentityTlsCertAuthFailed                           EventType = "login-identity-tls-cert-auth-failed"
	EventTypeAddIdentityTlsCertAuth                                   EventType = "add-identity-tls-cert-auth"
	EventTypeUpdateIdentityTlsCertAuth                                EventType = "update-identity-tls-cert-auth"
	EventTypeRevokeIdentityTlsCertAuth                                EventType = "revoke-identity-tls-cert-auth"
	EventTypeGetIdentityTlsCertAuth                                   EventType = "get-identity-tls-cert-auth"
	EventTypeLoginIdentityAwsAuth                                     EventType = "login-identity-aws-auth"
	EventTypeLoginIdentityAwsAuthFailed                               EventType = "login-identity-aws-auth-failed"
	EventTypeAddIdentityAwsAuth                                       EventType = "add-identity-aws-auth"
	EventTypeUpdateIdentityAwsAuth                                    EventType = "update-identity-aws-auth"
	EventTypeRevokeIdentityAwsAuth                                    EventType = "revoke-identity-aws-auth"
	EventTypeGetIdentityAwsAuth                                       EventType = "get-identity-aws-auth"
	EventTypeLoginIdentityOciAuth                                     EventType = "login-identity-oci-auth"
	EventTypeLoginIdentityOciAuthFailed                               EventType = "login-identity-oci-auth-failed"
	EventTypeAddIdentityOciAuth                                       EventType = "add-identity-oci-auth"
	EventTypeUpdateIdentityOciAuth                                    EventType = "update-identity-oci-auth"
	EventTypeRevokeIdentityOciAuth                                    EventType = "revoke-identity-oci-auth"
	EventTypeGetIdentityOciAuth                                       EventType = "get-identity-oci-auth"
	EventTypeLoginIdentityAzureAuth                                   EventType = "login-identity-azure-auth"
	EventTypeLoginIdentityAzureAuthFailed                             EventType = "login-identity-azure-auth-failed"
	EventTypeAddIdentityAzureAuth                                     EventType = "add-identity-azure-auth"
	EventTypeUpdateIdentityAzureAuth                                  EventType = "update-identity-azure-auth"
	EventTypeGetIdentityAzureAuth                                     EventType = "get-identity-azure-auth"
	EventTypeRevokeIdentityAzureAuth                                  EventType = "revoke-identity-azure-auth"
	EventTypeLoginIdentityLdapAuth                                    EventType = "login-identity-ldap-auth"
	EventTypeLoginIdentityLdapAuthFailed                              EventType = "login-identity-ldap-auth-failed"
	EventTypeAddIdentityLdapAuth                                      EventType = "add-identity-ldap-auth"
	EventTypeUpdateIdentityLdapAuth                                   EventType = "update-identity-ldap-auth"
	EventTypeGetIdentityLdapAuth                                      EventType = "get-identity-ldap-auth"
	EventTypeRevokeIdentityLdapAuth                                   EventType = "revoke-identity-ldap-auth"
	EventTypeCreateEnvironment                                        EventType = "create-environment"
	EventTypeUpdateEnvironment                                        EventType = "update-environment"
	EventTypeDeleteEnvironment                                        EventType = "delete-environment"
	EventTypeRestoreEnvironment                                       EventType = "restore-environment"
	EventTypeGetEnvironment                                           EventType = "get-environment"
	EventTypeAddProjectMember                                         EventType = "add-project-member"
	EventTypeAddBatchProjectMember                                    EventType = "add-project-members"
	EventTypeRemoveProjectMember                                      EventType = "remove-project-member"
	EventTypeGetProjectMemberPermissionAudit                          EventType = "get-project-member-permission-audit"
	EventTypeGetProjectIdentityPermissionAudit                        EventType = "get-project-identity-permission-audit"
	EventTypeCreateFolder                                             EventType = "create-folder"
	EventTypeUpdateFolder                                             EventType = "update-folder"
	EventTypeDeleteFolder                                             EventType = "delete-folder"
	EventTypeMoveFolder                                               EventType = "move-folder"
	EventTypeCreateWebhook                                            EventType = "create-webhook"
	EventTypeUpdateWebhookStatus                                      EventType = "update-webhook-status"
	EventTypeDeleteWebhook                                            EventType = "delete-webhook"
	EventTypeWebhookTriggered                                         EventType = "webhook-triggered"
	EventTypeGetSecretImports                                         EventType = "get-secret-imports"
	EventTypeGetSecretImport                                          EventType = "get-secret-import"
	EventTypeCreateSecretImport                                       EventType = "create-secret-import"
	EventTypeUpdateSecretImport                                       EventType = "update-secret-import"
	EventTypeDeleteSecretImport                                       EventType = "delete-secret-import"
	EventTypeUpdateUserProjectRole                                    EventType = "update-user-project-role"
	EventTypeUpdateUserProjectDeniedPermissions                       EventType = "update-user-project-denied-permissions"
	EventTypeAddProjectGroup                                          EventType = "add-project-group"
	EventTypeUpdateProjectGroup                                       EventType = "update-project-group"
	EventTypeRemoveProjectGroup                                       EventType = "remove-project-group"
	EventTypeSecretApprovalMerged                                     EventType = "secret-approval-merged"
	EventTypeSecretApprovalRequest                                    EventType = "secret-approval-request"
	EventTypeSecretApprovalClosed                                     EventType = "secret-approval-closed"
	EventTypeSecretApprovalReopened                                   EventType = "secret-approval-reopened"
	EventTypeSecretApprovalRequestReview                              EventType = "secret-approval-request-review"
	EventTypeSecretApprovalRequestAutoApproval                        EventType = "secret-approval-request-auto-approval"
	EventTypeGetAzureAdTemplates                                      EventType = "get-azure-ad-templates"
	EventTypeGetAdcsTemplates                                         EventType = "get-adcs-templates"
	EventTypeCreateCa                                                 EventType = "create-certificate-authority"
	EventTypeGetCa                                                    EventType = "get-certificate-authority"
	EventTypeGetCas                                                   EventType = "get-certificate-authorities"
	EventTypeUpdateCa                                                 EventType = "update-certificate-authority"
	EventTypeDeleteCa                                                 EventType = "delete-certificate-authority"
	EventTypeRenewCa                                                  EventType = "renew-certificate-authority"
	EventTypeExportCertManagerProject                                 EventType = "export-cert-manager-project"
	EventTypeGetCaCsr                                                 EventType = "get-certificate-authority-csr"
	EventTypeGetCaCerts                                               EventType = "get-certificate-authority-certs"
	EventTypeGetCaCert                                                EventType = "get-certificate-authority-cert"
	EventTypeSignIntermediate                                         EventType = "sign-intermediate"
	EventTypeImportCaCert                                             EventType = "import-certificate-authority-cert"
	EventTypeImportCaCrossSignedCert                                  EventType = "import-ca-cross-signed-cert"
	EventTypeDeleteCaCrossSignedCert                                  EventType = "delete-ca-cross-signed-cert"
	EventTypeGetCaCrls                                                EventType = "get-certificate-authority-crls"
	EventTypeRegenerateCaCrl                                          EventType = "regenerate-certificate-authority-crl"
	EventTypeGenerateCaCertificate                                    EventType = "generate-ca-certificate"
	EventTypeInstallCaCertVenafi                                      EventType = "install-ca-cert-venafi"
	EventTypeInstallCaCertAdcs                                        EventType = "install-ca-cert-adcs"
	EventTypeCreateCaSigningConfig                                    EventType = "create-ca-signing-config"
	EventTypeGetCaSigningConfig                                       EventType = "get-ca-signing-config"
	EventTypeUpdateCaSigningConfig                                    EventType = "update-ca-signing-config"
	EventTypeGetCaAutoRenewalConfig                                   EventType = "get-ca-auto-renewal-config"
	EventTypeUpdateCaAutoRenewalConfig                                EventType = "update-ca-auto-renewal-config"
	EventTypeIssueCert                                                EventType = "issue-cert"
	EventTypeImportCert                                               EventType = "import-cert"
	EventTypeSignCert                                                 EventType = "sign-cert"
	EventTypeGetCaCertificateTemplates                                EventType = "get-ca-certificate-templates"
	EventTypeGetCert                                                  EventType = "get-cert"
	EventTypeDeleteCert                                               EventType = "delete-cert"
	EventTypeRevokeCert                                               EventType = "revoke-cert"
	EventTypeRequestCertRevocation                                    EventType = "request-cert-revocation"
	EventTypeCertRevocationFailed                                     EventType = "cert-revocation-failed"
	EventTypeRequestCertDeletion                                      EventType = "request-cert-deletion"
	EventTypeCertDeletionFailed                                       EventType = "cert-deletion-failed"
	EventTypeAssignCertToApplication                                  EventType = "assign-cert-to-application"
	EventTypeGetCertBody                                              EventType = "get-cert-body"
	EventTypeGetCertPrivateKey                                        EventType = "get-cert-private-key"
	EventTypeGetCertBundle                                            EventType = "get-cert-bundle"
	EventTypeExportCertPkcs12                                         EventType = "export-cert-pkcs12"
	EventTypeCreatePkiAlert                                           EventType = "create-pki-alert"
	EventTypeGetPkiAlert                                              EventType = "get-pki-alert"
	EventTypeUpdatePkiAlert                                           EventType = "update-pki-alert"
	EventTypeDeletePkiAlert                                           EventType = "delete-pki-alert"
	EventTypeCreateCertificateInventoryView                           EventType = "create-certificate-inventory-view"
	EventTypeUpdateCertificateInventoryView                           EventType = "update-certificate-inventory-view"
	EventTypeDeleteCertificateInventoryView                           EventType = "delete-certificate-inventory-view"
	EventTypeCreatePkiCollection                                      EventType = "create-pki-collection"
	EventTypeGetPkiCollection                                         EventType = "get-pki-collection"
	EventTypeUpdatePkiCollection                                      EventType = "update-pki-collection"
	EventTypeDeletePkiCollection                                      EventType = "delete-pki-collection"
	EventTypeGetPkiCollectionItems                                    EventType = "get-pki-collection-items"
	EventTypeAddPkiCollectionItem                                     EventType = "add-pki-collection-item"
	EventTypeDeletePkiCollectionItem                                  EventType = "delete-pki-collection-item"
	EventTypeCreatePkiSubscriber                                      EventType = "create-pki-subscriber"
	EventTypeUpdatePkiSubscriber                                      EventType = "update-pki-subscriber"
	EventTypeDeletePkiSubscriber                                      EventType = "delete-pki-subscriber"
	EventTypeGetPkiSubscriber                                         EventType = "get-pki-subscriber"
	EventTypeIssuePkiSubscriberCert                                   EventType = "issue-pki-subscriber-cert"
	EventTypeSignPkiSubscriberCert                                    EventType = "sign-pki-subscriber-cert"
	EventTypeAutomatedRenewSubscriberCert                             EventType = "automated-renew-subscriber-cert"
	EventTypeAutomatedRenewCertificate                                EventType = "automated-renew-certificate"
	EventTypeAutomatedRenewCertificateFailed                          EventType = "automated-renew-certificate-failed"
	EventTypeCertificateIssuanceFailed                                EventType = "certificate-issuance-failed"
	EventTypeListPkiSubscriberCerts                                   EventType = "list-pki-subscriber-certs"
	EventTypeGetSubscriberActiveCertBundle                            EventType = "get-subscriber-active-cert-bundle"
	EventTypeCreateKms                                                EventType = "create-kms"
	EventTypeUpdateKms                                                EventType = "update-kms"
	EventTypeDeleteKms                                                EventType = "delete-kms"
	EventTypeGetKms                                                   EventType = "get-kms"
	EventTypeUpdateProjectKms                                         EventType = "update-project-kms"
	EventTypeGetProjectKmsBackup                                      EventType = "get-project-kms-backup"
	EventTypeLoadProjectKmsBackup                                     EventType = "load-project-kms-backup"
	EventTypeOrgAdminAccessProject                                    EventType = "org-admin-accessed-project"
	EventTypeOrgAdminBypassSso                                        EventType = "org-admin-bypassed-sso"
	EventTypeUserLogin                                                EventType = "user-login"
	EventTypeSelectOrganization                                       EventType = "select-organization"
	EventTypeSelectOrganizationRefused                                EventType = "select-organization-refused"
	EventTypeSelectSubOrganization                                    EventType = "select-sub-organization"
	EventTypeCreateCertificatePolicy                                  EventType = "create-certificate-policy"
	EventTypeUpdateCertificatePolicy                                  EventType = "update-certificate-policy"
	EventTypeDeleteCertificatePolicy                                  EventType = "delete-certificate-policy"
	EventTypeGetCertificatePolicy                                     EventType = "get-certificate-policy"
	EventTypeListCertificatePolicies                                  EventType = "list-certificate-policies"
	EventTypeCreateCertificateTemplateEstConfig                       EventType = "create-certificate-template-est-config"
	EventTypeUpdateCertificateTemplateEstConfig                       EventType = "update-certificate-template-est-config"
	EventTypeGetCertificateTemplateEstConfig                          EventType = "get-certificate-template-est-config"
	EventTypeCreateCertificateProfile                                 EventType = "create-certificate-profile"
	EventTypeUpdateCertificateProfile                                 EventType = "update-certificate-profile"
	EventTypeDeleteCertificateProfile                                 EventType = "delete-certificate-profile"
	EventTypeGetCertificateProfile                                    EventType = "get-certificate-profile"
	EventTypeListCertificateProfiles                                  EventType = "list-certificate-profiles"
	EventTypeCreatePkiApplication                                     EventType = "create-pki-application"
	EventTypeUpdatePkiApplication                                     EventType = "update-pki-application"
	EventTypeDeletePkiApplication                                     EventType = "delete-pki-application"
	EventTypeGetPkiApplication                                        EventType = "get-pki-application"
	EventTypeListPkiApplications                                      EventType = "list-pki-applications"
	EventTypeAttachPkiApplicationProfiles                             EventType = "attach-pki-application-profiles"
	EventTypeDetachPkiApplicationProfile                              EventType = "detach-pki-application-profile"
	EventTypeAddPkiApplicationMember                                  EventType = "add-pki-application-member"
	EventTypeUpdatePkiApplicationMemberRole                           EventType = "update-pki-application-member-role"
	EventTypeRemovePkiApplicationMember                               EventType = "remove-pki-application-member"
	EventTypeListPkiApplicationMembers                                EventType = "list-pki-application-members"
	EventTypeGetPkiApplicationEnrollment                              EventType = "get-pki-application-enrollment"
	EventTypeSetPkiApplicationApiEnrollment                           EventType = "set-pki-application-api-enrollment"
	EventTypeClearPkiApplicationApiEnrollment                         EventType = "clear-pki-application-api-enrollment"
	EventTypeSetPkiApplicationEstEnrollment                           EventType = "set-pki-application-est-enrollment"
	EventTypeClearPkiApplicationEstEnrollment                         EventType = "clear-pki-application-est-enrollment"
	EventTypeSetPkiApplicationAcmeEnrollment                          EventType = "set-pki-application-acme-enrollment"
	EventTypeClearPkiApplicationAcmeEnrollment                        EventType = "clear-pki-application-acme-enrollment"
	EventTypeRevealPkiApplicationAcmeEabSecret                        EventType = "reveal-pki-application-acme-eab-secret"
	EventTypeRotatePkiApplicationAcmeEabSecret                        EventType = "rotate-pki-application-acme-eab-secret"
	EventTypeSetPkiApplicationScepEnrollment                          EventType = "set-pki-application-scep-enrollment"
	EventTypeClearPkiApplicationScepEnrollment                        EventType = "clear-pki-application-scep-enrollment"
	EventTypeSetPkiApplicationMicrosoftAutoenrollmentEnrollment       EventType = "set-pki-application-microsoft-autoenrollment-enrollment"
	EventTypeClearPkiApplicationMicrosoftAutoenrollmentEnrollment     EventType = "clear-pki-application-microsoft-autoenrollment-enrollment"
	EventTypeReenrollPkiApplicationMicrosoftAutoenrollmentComputers   EventType = "reenroll-pki-application-microsoft-autoenrollment-computers"
	EventTypeGetCertManagerInstanceState                              EventType = "get-cert-manager-instance-state"
	EventTypeSetCertManagerActiveProject                              EventType = "set-cert-manager-active-project"
	EventTypeInviteCertManagerUsers                                   EventType = "invite-cert-manager-users"
	EventTypeUpdateCertManagerUser                                    EventType = "update-cert-manager-user"
	EventTypeRemoveCertManagerUser                                    EventType = "remove-cert-manager-user"
	EventTypeRemoveCertManagerUsersBatch                              EventType = "remove-cert-manager-users-batch"
	EventTypeAddCertManagerIdentity                                   EventType = "add-cert-manager-identity"
	EventTypeUpdateCertManagerIdentity                                EventType = "update-cert-manager-identity"
	EventTypeRemoveCertManagerIdentity                                EventType = "remove-cert-manager-identity"
	EventTypeAddCertManagerGroup                                      EventType = "add-cert-manager-group"
	EventTypeUpdateCertManagerGroup                                   EventType = "update-cert-manager-group"
	EventTypeRemoveCertManagerGroup                                   EventType = "remove-cert-manager-group"
	EventTypeIssueCertificateFromProfile                              EventType = "issue-certificate-from-profile"
	EventTypeSignCertificateFromProfile                               EventType = "sign-certificate-from-profile"
	EventTypeOrderCertificateFromProfile                              EventType = "order-certificate-from-profile"
	EventTypeRenewCertificate                                         EventType = "renew-certificate"
	EventTypeGetCertificateProfileLatestActiveBundle                  EventType = "get-certificate-profile-latest-active-bundle"
	EventTypeUpdateCertificateRenewalConfig                           EventType = "update-certificate-renewal-config"
	EventTypeUpdateCertificateMetadata                                EventType = "update-certificate-metadata"
	EventTypeUpdateCertificateCleanupConfig                           EventType = "update-certificate-cleanup-config"
	EventTypeCertificateCleanupCompleted                              EventType = "certificate-cleanup-completed"
	EventTypeDisableCertificateRenewalConfig                          EventType = "disable-certificate-renewal-config"
	EventTypeCreateCertificateRequest                                 EventType = "create-certificate-request"
	EventTypeGetCertificateRequest                                    EventType = "get-certificate-request"
	EventTypeGetCertificateFromRequest                                EventType = "get-certificate-from-request"
	EventTypeListCertificateRequests                                  EventType = "list-certificate-requests"
	EventTypeTriggerCertificateRequestValidation                      EventType = "trigger-certificate-request-validation"
	EventTypeCancelCertificateRequest                                 EventType = "cancel-certificate-request"
	EventTypeAttemptCreateSlackIntegration                            EventType = "attempt-create-slack-integration"
	EventTypeAttemptReinstallSlackIntegration                         EventType = "attempt-reinstall-slack-integration"
	EventTypeGetProjectSlackConfig                                    EventType = "get-project-slack-config"
	EventTypeUpdateProjectSlackConfig                                 EventType = "update-project-slack-config"
	EventTypeGetSlackIntegration                                      EventType = "get-slack-integration"
	EventTypeUpdateSlackIntegration                                   EventType = "update-slack-integration"
	EventTypeDeleteSlackIntegration                                   EventType = "delete-slack-integration"
	EventTypeGetProjectWorkflowIntegrationConfig                      EventType = "get-project-workflow-integration-config"
	EventTypeUpdateProjectWorkflowIntegrationConfig                   EventType = "update-project-workflow-integration-config"
	EventTypeIntegrationSynced                                        EventType = "integration-synced"
	EventTypeCreateCmek                                               EventType = "create-cmek"
	EventTypeUpdateCmek                                               EventType = "update-cmek"
	EventTypeRotateCmek                                               EventType = "rotate-cmek"
	EventTypeDeleteCmek                                               EventType = "delete-cmek"
	EventTypeGetCmeks                                                 EventType = "get-cmeks"
	EventTypeGetCmek                                                  EventType = "get-cmek"
	EventTypeCmekEncrypt                                              EventType = "cmek-encrypt"
	EventTypeCmekDecrypt                                              EventType = "cmek-decrypt"
	EventTypeCmekSign                                                 EventType = "cmek-sign"
	EventTypeCmekVerify                                               EventType = "cmek-verify"
	EventTypeCmekGenerateMac                                          EventType = "cmek-generate-mac"
	EventTypeCmekVerifyMac                                            EventType = "cmek-verify-mac"
	EventTypeCmekEncapsulate                                          EventType = "cmek-encapsulate"
	EventTypeCmekDecapsulate                                          EventType = "cmek-decapsulate"
	EventTypeCmekWrapKey                                              EventType = "cmek-wrap-key"
	EventTypeCmekUnwrapKey                                            EventType = "cmek-unwrap-key"
	EventTypeCmekListSigningAlgorithms                                EventType = "cmek-list-signing-algorithms"
	EventTypeCmekGetPublicKey                                         EventType = "cmek-get-public-key"
	EventTypeCmekGetPrivateKey                                        EventType = "cmek-get-private-key"
	EventTypeCmekBulkExportPrivateKeys                                EventType = "cmek-bulk-export-private-keys"
	EventTypeCmekBulkImportKeys                                       EventType = "cmek-bulk-import-keys"
	EventTypeUpdateExternalGroupOrgRoleMappings                       EventType = "update-external-group-org-role-mapping"
	EventTypeGetExternalGroupOrgRoleMappings                          EventType = "get-external-group-org-role-mapping"
	EventTypeCreateGroup                                              EventType = "create-group"
	EventTypeUpdateGroup                                              EventType = "update-group"
	EventTypeDeleteGroup                                              EventType = "delete-group"
	EventTypeLinkGroupToSubOrg                                        EventType = "link-group-to-sub-org"
	EventTypeUpdateGroupOrgMembership                                 EventType = "update-group-org-membership"
	EventTypeUnlinkGroupFromSubOrg                                    EventType = "unlink-group-from-sub-org"
	EventTypeAddUserToGroup                                           EventType = "add-user-to-group"
	EventTypeRemoveUserFromGroup                                      EventType = "remove-user-from-group"
	EventTypeAddIdentityToGroup                                       EventType = "add-identity-to-group"
	EventTypeRemoveIdentityFromGroup                                  EventType = "remove-identity-from-group"
	EventTypeAddGroupToProject                                        EventType = "add-group-to-project"
	EventTypeUpdateGroupProjectMembership                             EventType = "update-group-project-membership"
	EventTypeRemoveGroupFromProject                                   EventType = "remove-group-from-project"
	EventTypeRevokeOrgProjectAccess                                   EventType = "revoke-org-project-access"
	EventTypeGetProjectTemplates                                      EventType = "get-project-templates"
	EventTypeGetProjectTemplate                                       EventType = "get-project-template"
	EventTypeCreateProjectTemplate                                    EventType = "create-project-template"
	EventTypeUpdateProjectTemplate                                    EventType = "update-project-template"
	EventTypeDeleteProjectTemplate                                    EventType = "delete-project-template"
	EventTypeGetAppConnections                                        EventType = "get-app-connections"
	EventTypeGetAvailableAppConnectionsDetails                        EventType = "get-available-app-connections-details"
	EventTypeGetAppConnection                                         EventType = "get-app-connection"
	EventTypeCreateAppConnection                                      EventType = "create-app-connection"
	EventTypeUpdateAppConnection                                      EventType = "update-app-connection"
	EventTypeDeleteAppConnection                                      EventType = "delete-app-connection"
	EventTypeCreateHsmConnector                                       EventType = "create-hsm-connector"
	EventTypeUpdateHsmConnector                                       EventType = "update-hsm-connector"
	EventTypeDeleteHsmConnector                                       EventType = "delete-hsm-connector"
	EventTypeTestHsmConnector                                         EventType = "test-hsm-connector"
	EventTypeGetAppConnectionUsage                                    EventType = "get-app-connection-usage"
	EventTypeMigrateAppConnection                                     EventType = "migrate-app-connection"
	EventTypeRotateAppConnectionCredentials                           EventType = "rotate-app-connection-credentials"
	EventTypeCreateGithubApp                                          EventType = "create-github-app"
	EventTypeDeleteGithubApp                                          EventType = "delete-github-app"
	EventTypeCreateSharedSecret                                       EventType = "create-shared-secret"
	EventTypeCreateSecretRequest                                      EventType = "create-secret-request"
	EventTypeDeleteSharedSecret                                       EventType = "delete-shared-secret"
	EventTypeReadSharedSecret                                         EventType = "read-shared-secret"
	EventTypeGetSecretSyncs                                           EventType = "get-secret-syncs"
	EventTypeGetSecretSync                                            EventType = "get-secret-sync"
	EventTypeCreateSecretSync                                         EventType = "create-secret-sync"
	EventTypeUpdateSecretSync                                         EventType = "update-secret-sync"
	EventTypeDeleteSecretSync                                         EventType = "delete-secret-sync"
	EventTypeSecretSyncSyncSecrets                                    EventType = "secret-sync-sync-secrets"
	EventTypeSecretSyncImportSecrets                                  EventType = "secret-sync-import-secrets"
	EventTypeSecretSyncRemoveSecrets                                  EventType = "secret-sync-remove-secrets"
	EventTypeGetPkiSyncs                                              EventType = "get-pki-syncs"
	EventTypeGetPkiSync                                               EventType = "get-pki-sync"
	EventTypeGetPkiSyncCertificates                                   EventType = "get-pki-sync-certificates"
	EventTypeCreatePkiSync                                            EventType = "create-pki-sync"
	EventTypeUpdatePkiSync                                            EventType = "update-pki-sync"
	EventTypeDeletePkiSync                                            EventType = "delete-pki-sync"
	EventTypePkiSyncSyncCertificates                                  EventType = "pki-sync-sync-certificates"
	EventTypePkiSyncImportCertificates                                EventType = "pki-sync-import-certificates"
	EventTypePkiSyncRemoveCertificates                                EventType = "pki-sync-remove-certificates"
	EventTypePkiSyncHealthCheck                                       EventType = "pki-sync-health-check"
	EventTypePkiSyncTestHealthCheck                                   EventType = "pki-sync-test-health-check"
	EventTypePkiSyncLinkCertificates                                  EventType = "pki-sync-link-certificates"
	EventTypePkiSyncUnlinkCertificates                                EventType = "pki-sync-unlink-certificates"
	EventTypePkiSyncSkipCertificate                                   EventType = "pki-sync-skip-certificate"
	EventTypePkiSyncSetDefaultCertificate                             EventType = "pki-sync-set-default-certificate"
	EventTypePkiSyncClearDefaultCertificate                           EventType = "pki-sync-clear-default-certificate"
	EventTypeOidcGroupMembershipMappingAssignUser                     EventType = "oidc-group-membership-mapping-assign-user"
	EventTypeOidcGroupMembershipMappingRemoveUser                     EventType = "oidc-group-membership-mapping-remove-user"
	EventTypeOidcProvisionedPlaceholderAdopted                        EventType = "oidc-provisioned-placeholder-adopted"
	EventTypeSsoUserProfileSynced                                     EventType = "sso-user-profile-synced"
	EventTypeSsoUserEmailSyncSkipped                                  EventType = "sso-user-email-sync-skipped"
	EventTypeCreateKmipClient                                         EventType = "create-kmip-client"
	EventTypeUpdateKmipClient                                         EventType = "update-kmip-client"
	EventTypeDeleteKmipClient                                         EventType = "delete-kmip-client"
	EventTypeGetKmipClient                                            EventType = "get-kmip-client"
	EventTypeGetKmipClients                                           EventType = "get-kmip-clients"
	EventTypeCreateKmipClientCertificate                              EventType = "create-kmip-client-certificate"
	EventTypeSetupKmip                                                EventType = "setup-kmip"
	EventTypeGetKmip                                                  EventType = "get-kmip"
	EventTypeRegisterKmipServer                                       EventType = "register-kmip-server"
	EventTypeKmipServerConnect                                        EventType = "kmip-server-connect"
	EventTypeKmipOperationCreate                                      EventType = "kmip-operation-create"
	EventTypeKmipOperationGet                                         EventType = "kmip-operation-get"
	EventTypeKmipOperationDestroy                                     EventType = "kmip-operation-destroy"
	EventTypeKmipOperationGetAttributes                               EventType = "kmip-operation-get-attributes"
	EventTypeKmipOperationActivate                                    EventType = "kmip-operation-activate"
	EventTypeKmipOperationRevoke                                      EventType = "kmip-operation-revoke"
	EventTypeKmipOperationLocate                                      EventType = "kmip-operation-locate"
	EventTypeKmipOperationRegister                                    EventType = "kmip-operation-register"
	EventTypeGetSecretRotations                                       EventType = "get-secret-rotations"
	EventTypeGetSecretRotation                                        EventType = "get-secret-rotation"
	EventTypeGetSecretRotationGeneratedCredentials                    EventType = "get-secret-rotation-generated-credentials"
	EventTypeCreateSecretRotation                                     EventType = "create-secret-rotation"
	EventTypeUpdateSecretRotation                                     EventType = "update-secret-rotation"
	EventTypeDeleteSecretRotation                                     EventType = "delete-secret-rotation"
	EventTypeMoveSecretRotation                                       EventType = "move-secret-rotation"
	EventTypeSecretRotationRotateSecrets                              EventType = "secret-rotation-rotate-secrets"
	EventTypeReconcileSecretRotation                                  EventType = "reconcile-secret-rotation"
	EventTypeSecretRotationCheckCredentials                           EventType = "secret-rotation-check-credentials"
	EventTypeProjectAccessRequest                                     EventType = "project-access-request"
	EventTypeMicrosoftTeamsWorkflowIntegrationCreate                  EventType = "microsoft-teams-workflow-integration-create"
	EventTypeMicrosoftTeamsWorkflowIntegrationDelete                  EventType = "microsoft-teams-workflow-integration-delete"
	EventTypeMicrosoftTeamsWorkflowIntegrationUpdate                  EventType = "microsoft-teams-workflow-integration-update"
	EventTypeMicrosoftTeamsWorkflowIntegrationCheckInstallationStatus EventType = "microsoft-teams-workflow-integration-check-installation-status"
	EventTypeMicrosoftTeamsWorkflowIntegrationGetTeams                EventType = "microsoft-teams-workflow-integration-get-teams"
	EventTypeMicrosoftTeamsWorkflowIntegrationGet                     EventType = "microsoft-teams-workflow-integration-get"
	EventTypeMicrosoftTeamsWorkflowIntegrationList                    EventType = "microsoft-teams-workflow-integration-list"
	EventTypeProjectAssumePrivilegeSessionStart                       EventType = "project-assume-privileges-session-start"
	EventTypeProjectAssumePrivilegeSessionEnd                         EventType = "project-assume-privileges-session-end"
	EventTypeGetProjectPitCommits                                     EventType = "get-project-pit-commits"
	EventTypeGetProjectPitCommitAuthors                               EventType = "get-project-pit-commit-authors"
	EventTypeGetProjectPitCommitChanges                               EventType = "get-project-pit-commit-changes"
	EventTypeGetProjectPitCommitCount                                 EventType = "get-project-pit-commit-count"
	EventTypePitRollbackCommit                                        EventType = "pit-rollback-commit"
	EventTypePitRevertCommit                                          EventType = "pit-revert-commit"
	EventTypePitGetFolderState                                        EventType = "pit-get-folder-state"
	EventTypePitCompareFolderStates                                   EventType = "pit-compare-folder-states"
	EventTypePitProcessNewCommitRaw                                   EventType = "pit-process-new-commit-raw"
	EventTypeSecretScanningDataSourceList                             EventType = "secret-scanning-data-source-list"
	EventTypeSecretScanningDataSourceCreate                           EventType = "secret-scanning-data-source-create"
	EventTypeSecretScanningDataSourceUpdate                           EventType = "secret-scanning-data-source-update"
	EventTypeSecretScanningDataSourceDelete                           EventType = "secret-scanning-data-source-delete"
	EventTypeSecretScanningDataSourceGet                              EventType = "secret-scanning-data-source-get"
	EventTypeSecretScanningDataSourceTriggerScan                      EventType = "secret-scanning-data-source-trigger-scan"
	EventTypeSecretScanningDataSourceScan                             EventType = "secret-scanning-data-source-scan"
	EventTypeSecretScanningResourceList                               EventType = "secret-scanning-resource-list"
	EventTypeSecretScanningResourceAdd                                EventType = "secret-scanning-resource-add"
	EventTypeSecretScanningResourceRemove                             EventType = "secret-scanning-resource-remove"
	EventTypeSecretScanningScanList                                   EventType = "secret-scanning-scan-list"
	EventTypeSecretScanningFindingList                                EventType = "secret-scanning-finding-list"
	EventTypeSecretScanningFindingLocationList                        EventType = "secret-scanning-finding-location-list"
	EventTypeSecretScanningFindingUpdate                              EventType = "secret-scanning-finding-update"
	EventTypeSecretScanningConfigGet                                  EventType = "secret-scanning-config-get"
	EventTypeSecretScanningConfigUpdate                               EventType = "secret-scanning-config-update"
	EventTypeUpdateOrg                                                EventType = "update-org"
	EventTypeUpdateOrgAiConfig                                        EventType = "update-org-ai-config"
	EventTypeUpdateOrgSsoSettings                                     EventType = "update-org-sso-settings"
	EventTypeCreateOidcConfig                                         EventType = "create-oidc-config"
	EventTypeUpdateOidcConfig                                         EventType = "update-oidc-config"
	EventTypeDeleteOidcConfig                                         EventType = "delete-oidc-config"
	EventTypeCreateSamlConfig                                         EventType = "create-saml-config"
	EventTypeUpdateSamlConfig                                         EventType = "update-saml-config"
	EventTypeDeleteSamlConfig                                         EventType = "delete-saml-config"
	EventTypeCreateLdapConfig                                         EventType = "create-ldap-config"
	EventTypeUpdateLdapConfig                                         EventType = "update-ldap-config"
	EventTypeDeleteLdapConfig                                         EventType = "delete-ldap-config"
	EventTypeCreateLdapGroupMap                                       EventType = "create-ldap-group-map"
	EventTypeDeleteLdapGroupMap                                       EventType = "delete-ldap-group-map"
	EventTypeEnableOrgWideSecretValueTracking                         EventType = "enable-org-wide-secret-value-tracking"
	EventTypeCreateProject                                            EventType = "create-project"
	EventTypeUpdateProject                                            EventType = "update-project"
	EventTypeDeleteProject                                            EventType = "delete-project"
	EventTypeRestoreProject                                           EventType = "restore-project"
	EventTypeCreateProjectRole                                        EventType = "create-project-role"
	EventTypeUpdateProjectRole                                        EventType = "update-project-role"
	EventTypeDeleteProjectRole                                        EventType = "delete-project-role"
	EventTypeListProjectRoles                                         EventType = "list-project-roles"
	EventTypeGetProjectRole                                           EventType = "get-project-role"
	EventTypeCreateOrgRole                                            EventType = "create-org-role"
	EventTypeUpdateOrgRole                                            EventType = "update-org-role"
	EventTypeDeleteOrgRole                                            EventType = "delete-org-role"
	EventTypeCreateSecretReminder                                     EventType = "create-secret-reminder"
	EventTypeGetSecretReminder                                        EventType = "get-secret-reminder"
	EventTypeDeleteSecretReminder                                     EventType = "delete-secret-reminder"
	EventTypeDashboardListSecrets                                     EventType = "dashboard-list-secrets"
	EventTypeDashboardGetSecretValue                                  EventType = "dashboard-get-secret-value"
	EventTypeDashboardGetSecretVersionValue                           EventType = "dashboard-get-secret-version-value"
	EventTypeSearchSecretsByMetadata                                  EventType = "search-secrets-by-metadata"
	EventTypeViewInsightsAuthMethods                                  EventType = "view-insights-auth-methods"
	EventTypeViewInsightsSecretsManagementCalendar                    EventType = "view-insights-secrets-management-calendar"
	EventTypeViewInsightsSecretsManagementAccessVolume                EventType = "view-insights-secrets-management-access-volume"
	EventTypeViewInsightsSecretsManagementUnusedAccess                EventType = "view-insights-secrets-management-unused-access"
	EventTypeViewInsightsSecretsManagementOrgAuthMethodDistribution   EventType = "view-insights-secrets-management-org-auth-method-distribution"
	EventTypeViewInsightsSecretsManagementAccessLocations             EventType = "view-insights-secrets-management-access-locations"
	EventTypeViewInsightsSecretsManagementSummary                     EventType = "view-insights-secrets-management-summary"
	EventTypeViewInsightsSecretsDuplication                           EventType = "view-insights-secrets-duplication"
	EventTypeViewInsightsOrgSecretsDuplication                        EventType = "view-insights-org-secrets-duplication"
	EventTypeViewInsightsSecretsManagementCounts                      EventType = "view-insights-secrets-management-counts"
	EventTypeViewInsightsSecretsManagementUsage                       EventType = "view-insights-secrets-management-usage"
	EventTypeViewInsightsSecretsManagementProjectWarnings             EventType = "view-insights-secrets-management-project-warnings"
	EventTypeCreateAuditReport                                        EventType = "create-audit-report"
	EventTypeGetAuditReports                                          EventType = "get-audit-reports"
	EventTypeGetAuditReport                                           EventType = "get-audit-report"
	EventTypeDeleteAuditReport                                        EventType = "delete-audit-report"
	EventTypeCreateOrgAuditReport                                     EventType = "create-org-audit-report"
	EventTypeGetOrgAuditReports                                       EventType = "get-org-audit-reports"
	EventTypeDeleteOrgAuditReport                                     EventType = "delete-org-audit-report"
	EventTypeViewInsightsPamSummary                                   EventType = "view-insights-pam-summary"
	EventTypeViewInsightsPamSessionActivity                           EventType = "view-insights-pam-session-activity"
	EventTypeViewInsightsPamTopActors                                 EventType = "view-insights-pam-top-actors"
	EventTypeViewInsightsPamResourceBreakdown                         EventType = "view-insights-pam-resource-breakdown"
	EventTypeViewInsightsPamRotationCalendar                          EventType = "view-insights-pam-rotation-calendar"
	EventTypePamSessionCredentialsGet                                 EventType = "pam-session-credentials-get"
	EventTypePamSessionStart                                          EventType = "pam-session-start"
	EventTypePamSessionEnd                                            EventType = "pam-session-end"
	EventTypePamSessionTerminate                                      EventType = "pam-session-terminate"
	EventTypePamSessionChunkUpload                                    EventType = "pam-session-chunk-upload"
	EventTypePamSessionUploadTokenInvalid                             EventType = "pam-session-upload-token-invalid"
	EventTypePamAccountTemplateCreate                                 EventType = "pam-account-template-create"
	EventTypePamAccountTemplateUpdate                                 EventType = "pam-account-template-update"
	EventTypePamAccountTemplateDelete                                 EventType = "pam-account-template-delete"
	EventTypePamFolderCreate                                          EventType = "pam-folder-create"
	EventTypePamFolderUpdate                                          EventType = "pam-folder-update"
	EventTypePamFolderDelete                                          EventType = "pam-folder-delete"
	EventTypeOrgAdminAccessPamFolder                                  EventType = "org-admin-accessed-pam-folder"
	EventTypePamProductMemberAdd                                      EventType = "pam-product-member-add"
	EventTypePamProductMemberUpdate                                   EventType = "pam-product-member-update"
	EventTypePamProductMemberRemove                                   EventType = "pam-product-member-remove"
	EventTypePamFolderMemberAdd                                       EventType = "pam-folder-member-add"
	EventTypePamFolderMemberUpdate                                    EventType = "pam-folder-member-update"
	EventTypePamFolderMemberRemove                                    EventType = "pam-folder-member-remove"
	EventTypePamAccountMemberAdd                                      EventType = "pam-account-member-add"
	EventTypePamAccountMemberUpdate                                   EventType = "pam-account-member-update"
	EventTypePamAccountMemberRemove                                   EventType = "pam-account-member-remove"
	EventTypePamAccountAccess                                         EventType = "pam-account-access"
	EventTypePamAccountCreate                                         EventType = "pam-account-create"
	EventTypePamAccountUpdate                                         EventType = "pam-account-update"
	EventTypePamAccountDelete                                         EventType = "pam-account-delete"
	EventTypePamAccountSshCaCreate                                    EventType = "pam-account-ssh-ca-create"
	EventTypePamAccountCredentialsView                                EventType = "pam-account-credentials-view"
	EventTypePamDiscoverySourceCreate                                 EventType = "pam-discovery-source-create"
	EventTypePamDiscoverySourceUpdate                                 EventType = "pam-discovery-source-update"
	EventTypePamDiscoverySourceDelete                                 EventType = "pam-discovery-source-delete"
	EventTypePamDiscoveryScan                                         EventType = "pam-discovery-scan"
	EventTypePamDiscoveredAccountImport                               EventType = "pam-discovered-account-import"
	EventTypePamAccountRotateCredentials                              EventType = "pam-account-rotate-credentials"
	EventTypePamAccountHeartbeat                                      EventType = "pam-account-heartbeat"
	EventTypePamAccountSetRotationAccount                             EventType = "pam-account-set-rotation-account"
	EventTypePamWebAccessSessionTicketCreated                         EventType = "pam-web-access-session-ticket-created"
	EventTypePamAccessRequestCreate                                   EventType = "pam-access-request-create"
	EventTypePamDevicePostureCheck                                    EventType = "pam-device-posture-check"
	EventTypePamAccessRequestReview                                   EventType = "pam-access-request-review"
	EventTypePamAccessGrantRevoke                                     EventType = "pam-access-grant-revoke"
	EventTypePamApprovalConfigUpdate                                  EventType = "pam-approval-config-update"
	EventTypeAgentVaultAccessBundleCreate                             EventType = "agent-vault-access-bundle-create"
	EventTypeAgentVaultAccessBundleUpdate                             EventType = "agent-vault-access-bundle-update"
	EventTypeAgentVaultAccessBundleDelete                             EventType = "agent-vault-access-bundle-delete"
	EventTypeAgentVaultServiceCreate                                  EventType = "agent-vault-service-create"
	EventTypeAgentVaultServiceUpdate                                  EventType = "agent-vault-service-update"
	EventTypeAgentVaultServiceDelete                                  EventType = "agent-vault-service-delete"
	EventTypeAgentVaultVariableCreate                                 EventType = "agent-vault-variable-create"
	EventTypeAgentVaultVariableUpdate                                 EventType = "agent-vault-variable-update"
	EventTypeAgentVaultVariableDelete                                 EventType = "agent-vault-variable-delete"
	EventTypeAgentVaultVariableValueView                              EventType = "agent-vault-variable-value-view"
	EventTypeAgentVaultOauthVariableConnect                           EventType = "agent-vault-oauth-variable-connect"
	EventTypeAgentVaultServiceOauthConnect                            EventType = "agent-vault-service-oauth-connect"
	EventTypeAgentVaultPersonalValuesSet                              EventType = "agent-vault-personal-values-set"
	EventTypeAgentVaultPersonalValuesDelete                           EventType = "agent-vault-personal-values-delete"
	EventTypeAgentVaultSkillCreate                                    EventType = "agent-vault-skill-create"
	EventTypeAgentVaultSkillVersionCreate                             EventType = "agent-vault-skill-version-create"
	EventTypeAgentVaultSkillRename                                    EventType = "agent-vault-skill-rename"
	EventTypeAgentVaultSkillVersionRestore                            EventType = "agent-vault-skill-version-restore"
	EventTypeAgentVaultSkillVersionView                               EventType = "agent-vault-skill-version-view"
	EventTypeAgentVaultSkillDelete                                    EventType = "agent-vault-skill-delete"
	EventTypeAgentVaultHookCreate                                     EventType = "agent-vault-hook-create"
	EventTypeAgentVaultHookUpdate                                     EventType = "agent-vault-hook-update"
	EventTypeAgentVaultHookDelete                                     EventType = "agent-vault-hook-delete"
	EventTypeAgentVaultAccessBundleSkillAdd                           EventType = "agent-vault-access-bundle-skill-add"
	EventTypeAgentVaultAccessBundleSkillRemove                        EventType = "agent-vault-access-bundle-skill-remove"
	EventTypeAgentVaultAccessBundleServiceAdd                         EventType = "agent-vault-access-bundle-service-add"
	EventTypeAgentVaultAccessBundleServiceRemove                      EventType = "agent-vault-access-bundle-service-remove"
	EventTypeAgentVaultSkillsDelivered                                EventType = "agent-vault-skills-delivered"
	EventTypeAgentVaultMemberAdd                                      EventType = "agent-vault-member-add"
	EventTypeAgentVaultMemberUpdate                                   EventType = "agent-vault-member-update"
	EventTypeAgentVaultMemberRemove                                   EventType = "agent-vault-member-remove"
	EventTypeAgentVaultAccessBundleMemberAdd                          EventType = "agent-vault-access-bundle-member-add"
	EventTypeAgentVaultAccessBundleMemberRemove                       EventType = "agent-vault-access-bundle-member-remove"
	EventTypeAgentVaultServiceMemberAdd                               EventType = "agent-vault-service-member-add"
	EventTypeAgentVaultServiceMemberRemove                            EventType = "agent-vault-service-member-remove"
	EventTypeAgentVaultSkillMemberAdd                                 EventType = "agent-vault-skill-member-add"
	EventTypeAgentVaultSkillMemberRemove                              EventType = "agent-vault-skill-member-remove"
	EventTypeAgentVaultSessionMint                                    EventType = "agent-vault-session-mint"
	EventTypeAgentVaultSessionUpdate                                  EventType = "agent-vault-session-update"
	EventTypeAgentVaultSessionRevoke                                  EventType = "agent-vault-session-revoke"
	EventTypeAgentVaultDelegationSet                                  EventType = "agent-vault-delegation-set"
	EventTypeAgentVaultDelegationDelete                               EventType = "agent-vault-delegation-delete"
	EventTypeAgentVaultProxyRegister                                  EventType = "agent-vault-proxy-register"
	EventTypeAgentVaultProxyTokenReissue                              EventType = "agent-vault-proxy-token-reissue"
	EventTypeAgentVaultProxyTokenRotate                               EventType = "agent-vault-proxy-token-rotate"
	EventTypeAgentVaultProxyEnroll                                    EventType = "agent-vault-proxy-enroll"
	EventTypeAgentVaultProxyUpdate                                    EventType = "agent-vault-proxy-update"
	EventTypeAgentVaultProxyRevoke                                    EventType = "agent-vault-proxy-revoke"
	EventTypeAgentVaultProxyDelete                                    EventType = "agent-vault-proxy-delete"
	EventTypeAgentVaultMcpGatewayCreate                               EventType = "agent-vault-mcp-gateway-create"
	EventTypeAgentVaultMcpGatewayUpdate                               EventType = "agent-vault-mcp-gateway-update"
	EventTypeAgentVaultMcpGatewayTokenRotate                          EventType = "agent-vault-mcp-gateway-token-rotate"
	EventTypeAgentVaultMcpGatewayRevoke                               EventType = "agent-vault-mcp-gateway-revoke"
	EventTypeAgentVaultMcpGatewayDelete                               EventType = "agent-vault-mcp-gateway-delete"
	EventTypeAgentVaultSessionLogSettingsUpdate                       EventType = "agent-vault-session-log-settings-update"
	EventTypeAgentVaultAllowedAppsUpdate                              EventType = "agent-vault-allowed-apps-update"
	EventTypeApprovalPolicyCreate                                     EventType = "approval-policy-create"
	EventTypeApprovalPolicyUpdate                                     EventType = "approval-policy-update"
	EventTypeApprovalPolicyDelete                                     EventType = "approval-policy-delete"
	EventTypeApprovalPolicyList                                       EventType = "approval-policy-list"
	EventTypeApprovalPolicyGet                                        EventType = "approval-policy-get"
	EventTypeApprovalRequestGet                                       EventType = "approval-request-get"
	EventTypeApprovalRequestList                                      EventType = "approval-request-list"
	EventTypeApprovalRequestCreate                                    EventType = "approval-request-create"
	EventTypeApprovalRequestApprove                                   EventType = "approval-request-approve"
	EventTypeApprovalRequestAutoApprove                               EventType = "approval-request-auto-approve"
	EventTypeApprovalRequestReject                                    EventType = "approval-request-reject"
	EventTypeApprovalRequestCancel                                    EventType = "approval-request-cancel"
	EventTypeApprovalRequestGrantList                                 EventType = "approval-request-grant-list"
	EventTypeApprovalRequestGrantGet                                  EventType = "approval-request-grant-get"
	EventTypeApprovalRequestGrantRevoke                               EventType = "approval-request-grant-revoke"
	EventTypePamAccessPolicyBypassed                                  EventType = "pam-access-policy-bypassed"
	EventTypePamAccessRequestAutoApproved                             EventType = "pam-access-request-auto-approved"
	EventTypeAccessApprovalRequestCreate                              EventType = "access-approval-request-create"
	EventTypeAccessApprovalRequestReview                              EventType = "access-approval-request-review"
	EventTypeAccessApprovalRequestRevoke                              EventType = "access-approval-request-revoke"
	EventTypeAccessApprovalRequestDelegatedDispatchRetry              EventType = "access-approval-request-delegated-dispatch-retry"
	EventTypeAccessApprovalRequestDelegatedDecision                   EventType = "access-approval-request-delegated-decision"
	EventTypeAccessApprovalRequestCancel                              EventType = "access-approval-request-cancel"
	EventTypeAccessApprovalRequestUpdate                              EventType = "access-approval-request-update"
	EventTypeViewAuditLogs                                            EventType = "view-audit-logs"
	EventTypeExportAuditLogs                                          EventType = "export-audit-logs"
	EventTypeCreateAcmeAccount                                        EventType = "create-acme-account"
	EventTypeRetrieveAcmeAccount                                      EventType = "retrieve-acme-account"
	EventTypeCreateAcmeOrder                                          EventType = "create-acme-order"
	EventTypeFinalizeAcmeOrder                                        EventType = "finalize-acme-order"
	EventTypeDownloadAcmeCertificate                                  EventType = "download-acme-certificate"
	EventTypeRespondToAcmeChallenge                                   EventType = "respond-to-acme-challenge"
	EventTypePassAcmeChallenge                                        EventType = "pass-acme-challenge"
	EventTypeAttemptAcmeChallenge                                     EventType = "attempt-acme-challenge"
	EventTypeFailAcmeChallenge                                        EventType = "fail-acme-challenge"
	EventTypeCreateDynamicSecret                                      EventType = "create-dynamic-secret"
	EventTypeUpdateDynamicSecret                                      EventType = "update-dynamic-secret"
	EventTypeDeleteDynamicSecret                                      EventType = "delete-dynamic-secret"
	EventTypeGetDynamicSecret                                         EventType = "get-dynamic-secret"
	EventTypeListDynamicSecrets                                       EventType = "list-dynamic-secrets"
	EventTypeCreateProxiedService                                     EventType = "create-proxied-service"
	EventTypeUpdateProxiedService                                     EventType = "update-proxied-service"
	EventTypeDeleteProxiedService                                     EventType = "delete-proxied-service"
	EventTypeSignAgentProxyIntermediateCa                             EventType = "sign-agent-proxy-intermediate-ca"
	EventTypeCreateDynamicSecretLease                                 EventType = "create-dynamic-secret-lease"
	EventTypeDeleteDynamicSecretLease                                 EventType = "delete-dynamic-secret-lease"
	EventTypeRenewDynamicSecretLease                                  EventType = "renew-dynamic-secret-lease"
	EventTypeListDynamicSecretLeases                                  EventType = "list-dynamic-secret-leases"
	EventTypeGetDynamicSecretLease                                    EventType = "get-dynamic-secret-lease"
	EventTypeCreatePkiDiscovery                                       EventType = "create-pki-discovery"
	EventTypeUpdatePkiDiscovery                                       EventType = "update-pki-discovery"
	EventTypeDeletePkiDiscovery                                       EventType = "delete-pki-discovery"
	EventTypeGetPkiDiscovery                                          EventType = "get-pki-discovery"
	EventTypeGetPkiDiscoveries                                        EventType = "get-pki-discoveries"
	EventTypeTriggerPkiDiscoveryScan                                  EventType = "trigger-pki-discovery-scan"
	EventTypeGetPkiInstallation                                       EventType = "get-pki-installation"
	EventTypeGetPkiInstallations                                      EventType = "get-pki-installations"
	EventTypeUpdatePkiInstallation                                    EventType = "update-pki-installation"
	EventTypeDeletePkiInstallation                                    EventType = "delete-pki-installation"
	EventTypeCreatePkiSigner                                          EventType = "create-pki-signer"
	EventTypeUpdatePkiSigner                                          EventType = "update-pki-signer"
	EventTypeDeletePkiSigner                                          EventType = "delete-pki-signer"
	EventTypeGetPkiSigner                                             EventType = "get-pki-signer"
	EventTypeGetPkiSigners                                            EventType = "get-pki-signers"
	EventTypeGetPkiSignerPublicKey                                    EventType = "get-pki-signer-public-key"
	EventTypeGetPkiSigningOperations                                  EventType = "get-pki-signing-operations"
	EventTypeGetPkiSigningOperation                                   EventType = "get-pki-signing-operation"
	EventTypePkiSignerSign                                            EventType = "pki-signer-sign"
	EventTypeEnablePkiSigner                                          EventType = "enable-pki-signer"
	EventTypeDisablePkiSigner                                         EventType = "disable-pki-signer"
	EventTypeReissuePkiSignerCertificate                              EventType = "reissue-pki-signer-certificate"
	EventTypeRenewPkiSignerCertificate                                EventType = "renew-pki-signer-certificate"
	EventTypeRevokePkiSignerCertificate                               EventType = "revoke-pki-signer-certificate"
	EventTypePkiSignerCertificateRevocationDecided                    EventType = "pki-signer-certificate-revocation-decided"
	EventTypePkiSignerCertificateRevokedByCa                          EventType = "pki-signer-certificate-revoked-by-ca"
	EventTypeImportPkiSignerCertificate                               EventType = "import-pki-signer-certificate"
	EventTypeExportPkiSignerCertificate                               EventType = "export-pki-signer-certificate"
	EventTypeUpdatePkiSignerApprovalPolicy                            EventType = "update-pki-signer-approval-policy"
	EventTypePkiSignerRequestToSign                                   EventType = "pki-signer-request-to-sign"
	EventTypePkiSignerPreApproveSigning                               EventType = "pki-signer-pre-approve-signing"
	EventTypePkiSignerRevokeRequest                                   EventType = "pki-signer-revoke-request"
	EventTypeAddPkiSignerMember                                       EventType = "add-pki-signer-member"
	EventTypeUpdatePkiSignerMember                                    EventType = "update-pki-signer-member"
	EventTypeRemovePkiSignerMember                                    EventType = "remove-pki-signer-member"
	EventTypeScepEnrollment                                           EventType = "scep-enrollment"
	EventTypeScepRenewal                                              EventType = "scep-renewal"
	EventTypeScepDynamicChallengeGenerated                            EventType = "scep-dynamic-challenge-generated"
	EventTypeMicrosoftAutoenrollmentIssuance                          EventType = "microsoft-autoenrollment-issuance"
	EventTypeMicrosoftAutoenrollmentRenewal                           EventType = "microsoft-autoenrollment-renewal"
	EventTypeMicrosoftAutoenrollmentRequestRefused                    EventType = "microsoft-autoenrollment-request-refused"
	EventTypeSecretValidationRuleCreate                               EventType = "secret-validation-rule-create"
	EventTypeSecretValidationRuleUpdate                               EventType = "secret-validation-rule-update"
	EventTypeSecretValidationRuleDelete                               EventType = "secret-validation-rule-delete"
	EventTypeExternalMigrationCreate                                  EventType = "external-migration-create"
	EventTypeExternalMigrationUpdate                                  EventType = "external-migration-update"
	EventTypeExternalMigrationDelete                                  EventType = "external-migration-delete"
	EventTypeImportVaultSecrets                                       EventType = "import-vault-secrets"
	EventTypeCreateOauthClient                                        EventType = "create-oauth-client"
	EventTypeUpdateOauthClient                                        EventType = "update-oauth-client"
	EventTypeDeleteOauthClient                                        EventType = "delete-oauth-client"
	EventTypeRotateOauthClientSecret                                  EventType = "rotate-oauth-client-secret"
	EventTypeOauthClientAuthorize                                     EventType = "oauth-client-authorize"
	EventTypeOauthClientTokenExchange                                 EventType = "oauth-client-token-exchange"
	EventTypeRevokeMcpConnection                                      EventType = "revoke-mcp-connection"
	EventTypeIssueOidcToken                                           EventType = "issue-oidc-token"
	EventTypeCreateEmailDomain                                        EventType = "create-email-domain"
	EventTypeVerifyEmailDomain                                        EventType = "verify-email-domain"
	EventTypeDeleteEmailDomain                                        EventType = "delete-email-domain"
	EventTypeGatewayCreate                                            EventType = "gateway-create"
	EventTypeGatewayUpdate                                            EventType = "gateway-update"
	EventTypeGatewayDelete                                            EventType = "gateway-delete"
	EventTypeGatewayEnrollmentTokenCreate                             EventType = "gateway-enrollment-token-create"
	EventTypeGatewayEnroll                                            EventType = "gateway-enroll"
	EventTypeGatewayConnect                                           EventType = "gateway-connect"
	EventTypeResourceAuthMethodLogin                                  EventType = "resource-auth-method-login"
	EventTypeResourceAuthMethodLoginFailed                            EventType = "resource-auth-method-login-failed"
	EventTypeResourceAuthMethodCreate                                 EventType = "resource-auth-method-create"
	EventTypeResourceAuthMethodUpdate                                 EventType = "resource-auth-method-update"
	EventTypeResourceAuthMethodRevoke                                 EventType = "resource-auth-method-revoke"
	EventTypeRelayCreate                                              EventType = "relay-create"
	EventTypeRelayUpdate                                              EventType = "relay-update"
	EventTypeRelayDelete                                              EventType = "relay-delete"
	EventTypeRelayEnrollmentTokenCreate                               EventType = "relay-enrollment-token-create"
	EventTypeKmipServerCreate                                         EventType = "kmip-server-create"
	EventTypeKmipServerUpdate                                         EventType = "kmip-server-update"
	EventTypeKmipServerDelete                                         EventType = "kmip-server-delete"
	EventTypeKmipServerEnrollmentTokenCreate                          EventType = "kmip-server-enrollment-token-create"
	EventTypeGatewayPoolCreate                                        EventType = "gateway-pool-create"
	EventTypeGatewayPoolUpdate                                        EventType = "gateway-pool-update"
	EventTypeGatewayPoolDelete                                        EventType = "gateway-pool-delete"
	EventTypeGatewayPoolAddMember                                     EventType = "gateway-pool-add-member"
	EventTypeGatewayPoolRemoveMember                                  EventType = "gateway-pool-remove-member"
	EventTypeCreateHoneyToken                                         EventType = "create-honey-token"
	EventTypeUpdateHoneyToken                                         EventType = "update-honey-token"
	EventTypeRevokeHoneyToken                                         EventType = "revoke-honey-token"
	EventTypeDeleteHoneyToken                                         EventType = "delete-honey-token"
	EventTypeTriggerHoneyToken                                        EventType = "trigger-honey-token"
	EventTypeCreateProjectFolderGrant                                 EventType = "create-project-folder-grant"
	EventTypeDeleteProjectFolderGrant                                 EventType = "delete-project-folder-grant"
	EventTypeCreateSecretFolderAccess                                 EventType = "create-secret-folder-access"
	EventTypeUpdateSecretFolderAccess                                 EventType = "update-secret-folder-access"
	EventTypeDeleteSecretFolderAccess                                 EventType = "delete-secret-folder-access"
	EventTypeListPkiResourceAccess                                    EventType = "list-pki-resource-access"
	EventTypeGrantPkiResourceAccess                                   EventType = "grant-pki-resource-access"
	EventTypeUpdatePkiResourceAccess                                  EventType = "update-pki-resource-access"
	EventTypeRevokePkiResourceAccess                                  EventType = "revoke-pki-resource-access"
	EventTypeCreateAlert                                              EventType = "create-alert"
	EventTypeUpdateAlert                                              EventType = "update-alert"
	EventTypeDeleteAlert                                              EventType = "delete-alert"
	EventTypeTestAlertChannel                                         EventType = "test-alert-channel"
	EventTypeAlertDeliveryFailed                                      EventType = "alert-delivery-failed"
	EventTypeCreateAuditLogStream                                     EventType = "create-audit-log-stream"
	EventTypeUpdateAuditLogStream                                     EventType = "update-audit-log-stream"
	EventTypeDeleteAuditLogStream                                     EventType = "delete-audit-log-stream"
	EventTypePermissionDenied                                         EventType = "permission-denied"
	EventTypeUpdateAuditLogSettings                                   EventType = "update-audit-log-settings"
	EventTypeIacStateImport                                           EventType = "iac-state-import"
	EventTypeIacStackDelete                                           EventType = "iac-stack-delete"
)

// AllEventTypes lists every event type in catalog order.
var AllEventTypes = []EventType{
	EventTypeGetSecrets,
	EventTypeGetSecret,
	EventTypeRevealSecret,
	EventTypeCreateSecret,
	EventTypeCreateSecrets,
	EventTypeUpdateSecret,
	EventTypeUpdateSecrets,
	EventTypeMoveSecrets,
	EventTypeSearchSecretsByValue,
	EventTypeDuplicateSecret,
	EventTypeDeleteSecret,
	EventTypeDeleteSecrets,
	EventTypeRedactSecretVersionValue,
	EventTypeGetProjectKey,
	EventTypeAuthorizeIntegration,
	EventTypeUpdateIntegrationAuth,
	EventTypeUnauthorizeIntegration,
	EventTypeCreateIntegration,
	EventTypeDeleteIntegration,
	EventTypeManualSyncIntegration,
	EventTypeAddTrustedIp,
	EventTypeUpdateTrustedIp,
	EventTypeDeleteTrustedIp,
	EventTypeCreateServiceToken,
	EventTypeDeleteServiceToken,
	EventTypeCreateSubOrganization,
	EventTypeUpdateSubOrganization,
	EventTypeDeleteSubOrganization,
	EventTypeJoinSubOrganization,
	EventTypeCreateIdentity,
	EventTypeUpdateIdentity,
	EventTypeDeleteIdentity,
	EventTypeUpdateUserOrgMembership,
	EventTypeDeleteUserOrgMembership,
	EventTypeInviteOrgMembers,
	EventTypeCreateIdentityOrgMembership,
	EventTypeUpdateIdentityOrgMembership,
	EventTypeDeleteIdentityOrgMembership,
	EventTypeCreateIdentityProjectMembership,
	EventTypeUpdateIdentityProjectMembership,
	EventTypeDeleteIdentityProjectMembership,
	EventTypeMachineIdentityAuthTemplateCreate,
	EventTypeMachineIdentityAuthTemplateUpdate,
	EventTypeMachineIdentityAuthTemplateDelete,
	EventTypeLoginIdentityUniversalAuth,
	EventTypeLoginIdentityUniversalAuthFailed,
	EventTypeAddIdentityUniversalAuth,
	EventTypeUpdateIdentityUniversalAuth,
	EventTypeGetIdentityUniversalAuth,
	EventTypeRevokeIdentityUniversalAuth,
	EventTypeCreateTokenIdentityTokenAuth,
	EventTypeUpdateTokenIdentityTokenAuth,
	EventTypeGetTokensIdentityTokenAuth,
	EventTypeGetTokenIdentityTokenAuth,
	EventTypeAddIdentityTokenAuth,
	EventTypeUpdateIdentityTokenAuth,
	EventTypeGetIdentityTokenAuth,
	EventTypeRevokeIdentityTokenAuth,
	EventTypeLoginIdentityKubernetesAuth,
	EventTypeLoginIdentityKubernetesAuthFailed,
	EventTypeAddIdentityKubernetesAuth,
	EventTypeUpdateIdentityKubenetesAuth,
	EventTypeGetIdentityKubernetesAuth,
	EventTypeRevokeIdentityKubernetesAuth,
	EventTypeLoginIdentityOidcAuth,
	EventTypeLoginIdentityOidcAuthFailed,
	EventTypeAddIdentityOidcAuth,
	EventTypeUpdateIdentityOidcAuth,
	EventTypeGetIdentityOidcAuth,
	EventTypeRevokeIdentityOidcAuth,
	EventTypeLoginIdentityJwtAuth,
	EventTypeLoginIdentityJwtAuthFailed,
	EventTypeAddIdentityJwtAuth,
	EventTypeUpdateIdentityJwtAuth,
	EventTypeGetIdentityJwtAuth,
	EventTypeRevokeIdentityJwtAuth,
	EventTypeLoginIdentitySpiffeAuth,
	EventTypeLoginIdentitySpiffeAuthFailed,
	EventTypeAddIdentitySpiffeAuth,
	EventTypeUpdateIdentitySpiffeAuth,
	EventTypeGetIdentitySpiffeAuth,
	EventTypeRevokeIdentitySpiffeAuth,
	EventTypeRefreshIdentitySpiffeAuthBundle,
	EventTypeCreateIdentityUniversalAuthClientSecret,
	EventTypeRevokeIdentityUniversalAuthClientSecret,
	EventTypeClearIdentityUniversalAuthLockouts,
	EventTypeClearIdentityLdapAuthLockouts,
	EventTypeGetIdentityUniversalAuthClientSecrets,
	EventTypeGetIdentityUniversalAuthClientSecretById,
	EventTypeLoginIdentityGcpAuth,
	EventTypeLoginIdentityGcpAuthFailed,
	EventTypeAddIdentityGcpAuth,
	EventTypeUpdateIdentityGcpAuth,
	EventTypeRevokeIdentityGcpAuth,
	EventTypeGetIdentityGcpAuth,
	EventTypeLoginIdentityAlicloudAuth,
	EventTypeLoginIdentityAlicloudAuthFailed,
	EventTypeAddIdentityAlicloudAuth,
	EventTypeUpdateIdentityAlicloudAuth,
	EventTypeRevokeIdentityAlicloudAuth,
	EventTypeGetIdentityAlicloudAuth,
	EventTypeLoginIdentityTlsCertAuth,
	EventTypeLoginIdentityTlsCertAuthFailed,
	EventTypeAddIdentityTlsCertAuth,
	EventTypeUpdateIdentityTlsCertAuth,
	EventTypeRevokeIdentityTlsCertAuth,
	EventTypeGetIdentityTlsCertAuth,
	EventTypeLoginIdentityAwsAuth,
	EventTypeLoginIdentityAwsAuthFailed,
	EventTypeAddIdentityAwsAuth,
	EventTypeUpdateIdentityAwsAuth,
	EventTypeRevokeIdentityAwsAuth,
	EventTypeGetIdentityAwsAuth,
	EventTypeLoginIdentityOciAuth,
	EventTypeLoginIdentityOciAuthFailed,
	EventTypeAddIdentityOciAuth,
	EventTypeUpdateIdentityOciAuth,
	EventTypeRevokeIdentityOciAuth,
	EventTypeGetIdentityOciAuth,
	EventTypeLoginIdentityAzureAuth,
	EventTypeLoginIdentityAzureAuthFailed,
	EventTypeAddIdentityAzureAuth,
	EventTypeUpdateIdentityAzureAuth,
	EventTypeGetIdentityAzureAuth,
	EventTypeRevokeIdentityAzureAuth,
	EventTypeLoginIdentityLdapAuth,
	EventTypeLoginIdentityLdapAuthFailed,
	EventTypeAddIdentityLdapAuth,
	EventTypeUpdateIdentityLdapAuth,
	EventTypeGetIdentityLdapAuth,
	EventTypeRevokeIdentityLdapAuth,
	EventTypeCreateEnvironment,
	EventTypeUpdateEnvironment,
	EventTypeDeleteEnvironment,
	EventTypeRestoreEnvironment,
	EventTypeGetEnvironment,
	EventTypeAddProjectMember,
	EventTypeAddBatchProjectMember,
	EventTypeRemoveProjectMember,
	EventTypeGetProjectMemberPermissionAudit,
	EventTypeGetProjectIdentityPermissionAudit,
	EventTypeCreateFolder,
	EventTypeUpdateFolder,
	EventTypeDeleteFolder,
	EventTypeMoveFolder,
	EventTypeCreateWebhook,
	EventTypeUpdateWebhookStatus,
	EventTypeDeleteWebhook,
	EventTypeWebhookTriggered,
	EventTypeGetSecretImports,
	EventTypeGetSecretImport,
	EventTypeCreateSecretImport,
	EventTypeUpdateSecretImport,
	EventTypeDeleteSecretImport,
	EventTypeUpdateUserProjectRole,
	EventTypeUpdateUserProjectDeniedPermissions,
	EventTypeAddProjectGroup,
	EventTypeUpdateProjectGroup,
	EventTypeRemoveProjectGroup,
	EventTypeSecretApprovalMerged,
	EventTypeSecretApprovalRequest,
	EventTypeSecretApprovalClosed,
	EventTypeSecretApprovalReopened,
	EventTypeSecretApprovalRequestReview,
	EventTypeSecretApprovalRequestAutoApproval,
	EventTypeGetAzureAdTemplates,
	EventTypeGetAdcsTemplates,
	EventTypeCreateCa,
	EventTypeGetCa,
	EventTypeGetCas,
	EventTypeUpdateCa,
	EventTypeDeleteCa,
	EventTypeRenewCa,
	EventTypeExportCertManagerProject,
	EventTypeGetCaCsr,
	EventTypeGetCaCerts,
	EventTypeGetCaCert,
	EventTypeSignIntermediate,
	EventTypeImportCaCert,
	EventTypeImportCaCrossSignedCert,
	EventTypeDeleteCaCrossSignedCert,
	EventTypeGetCaCrls,
	EventTypeRegenerateCaCrl,
	EventTypeGenerateCaCertificate,
	EventTypeInstallCaCertVenafi,
	EventTypeInstallCaCertAdcs,
	EventTypeCreateCaSigningConfig,
	EventTypeGetCaSigningConfig,
	EventTypeUpdateCaSigningConfig,
	EventTypeGetCaAutoRenewalConfig,
	EventTypeUpdateCaAutoRenewalConfig,
	EventTypeIssueCert,
	EventTypeImportCert,
	EventTypeSignCert,
	EventTypeGetCaCertificateTemplates,
	EventTypeGetCert,
	EventTypeDeleteCert,
	EventTypeRevokeCert,
	EventTypeRequestCertRevocation,
	EventTypeCertRevocationFailed,
	EventTypeRequestCertDeletion,
	EventTypeCertDeletionFailed,
	EventTypeAssignCertToApplication,
	EventTypeGetCertBody,
	EventTypeGetCertPrivateKey,
	EventTypeGetCertBundle,
	EventTypeExportCertPkcs12,
	EventTypeCreatePkiAlert,
	EventTypeGetPkiAlert,
	EventTypeUpdatePkiAlert,
	EventTypeDeletePkiAlert,
	EventTypeCreateCertificateInventoryView,
	EventTypeUpdateCertificateInventoryView,
	EventTypeDeleteCertificateInventoryView,
	EventTypeCreatePkiCollection,
	EventTypeGetPkiCollection,
	EventTypeUpdatePkiCollection,
	EventTypeDeletePkiCollection,
	EventTypeGetPkiCollectionItems,
	EventTypeAddPkiCollectionItem,
	EventTypeDeletePkiCollectionItem,
	EventTypeCreatePkiSubscriber,
	EventTypeUpdatePkiSubscriber,
	EventTypeDeletePkiSubscriber,
	EventTypeGetPkiSubscriber,
	EventTypeIssuePkiSubscriberCert,
	EventTypeSignPkiSubscriberCert,
	EventTypeAutomatedRenewSubscriberCert,
	EventTypeAutomatedRenewCertificate,
	EventTypeAutomatedRenewCertificateFailed,
	EventTypeCertificateIssuanceFailed,
	EventTypeListPkiSubscriberCerts,
	EventTypeGetSubscriberActiveCertBundle,
	EventTypeCreateKms,
	EventTypeUpdateKms,
	EventTypeDeleteKms,
	EventTypeGetKms,
	EventTypeUpdateProjectKms,
	EventTypeGetProjectKmsBackup,
	EventTypeLoadProjectKmsBackup,
	EventTypeOrgAdminAccessProject,
	EventTypeOrgAdminBypassSso,
	EventTypeUserLogin,
	EventTypeSelectOrganization,
	EventTypeSelectOrganizationRefused,
	EventTypeSelectSubOrganization,
	EventTypeCreateCertificatePolicy,
	EventTypeUpdateCertificatePolicy,
	EventTypeDeleteCertificatePolicy,
	EventTypeGetCertificatePolicy,
	EventTypeListCertificatePolicies,
	EventTypeCreateCertificateTemplateEstConfig,
	EventTypeUpdateCertificateTemplateEstConfig,
	EventTypeGetCertificateTemplateEstConfig,
	EventTypeCreateCertificateProfile,
	EventTypeUpdateCertificateProfile,
	EventTypeDeleteCertificateProfile,
	EventTypeGetCertificateProfile,
	EventTypeListCertificateProfiles,
	EventTypeCreatePkiApplication,
	EventTypeUpdatePkiApplication,
	EventTypeDeletePkiApplication,
	EventTypeGetPkiApplication,
	EventTypeListPkiApplications,
	EventTypeAttachPkiApplicationProfiles,
	EventTypeDetachPkiApplicationProfile,
	EventTypeAddPkiApplicationMember,
	EventTypeUpdatePkiApplicationMemberRole,
	EventTypeRemovePkiApplicationMember,
	EventTypeListPkiApplicationMembers,
	EventTypeGetPkiApplicationEnrollment,
	EventTypeSetPkiApplicationApiEnrollment,
	EventTypeClearPkiApplicationApiEnrollment,
	EventTypeSetPkiApplicationEstEnrollment,
	EventTypeClearPkiApplicationEstEnrollment,
	EventTypeSetPkiApplicationAcmeEnrollment,
	EventTypeClearPkiApplicationAcmeEnrollment,
	EventTypeRevealPkiApplicationAcmeEabSecret,
	EventTypeRotatePkiApplicationAcmeEabSecret,
	EventTypeSetPkiApplicationScepEnrollment,
	EventTypeClearPkiApplicationScepEnrollment,
	EventTypeSetPkiApplicationMicrosoftAutoenrollmentEnrollment,
	EventTypeClearPkiApplicationMicrosoftAutoenrollmentEnrollment,
	EventTypeReenrollPkiApplicationMicrosoftAutoenrollmentComputers,
	EventTypeGetCertManagerInstanceState,
	EventTypeSetCertManagerActiveProject,
	EventTypeInviteCertManagerUsers,
	EventTypeUpdateCertManagerUser,
	EventTypeRemoveCertManagerUser,
	EventTypeRemoveCertManagerUsersBatch,
	EventTypeAddCertManagerIdentity,
	EventTypeUpdateCertManagerIdentity,
	EventTypeRemoveCertManagerIdentity,
	EventTypeAddCertManagerGroup,
	EventTypeUpdateCertManagerGroup,
	EventTypeRemoveCertManagerGroup,
	EventTypeIssueCertificateFromProfile,
	EventTypeSignCertificateFromProfile,
	EventTypeOrderCertificateFromProfile,
	EventTypeRenewCertificate,
	EventTypeGetCertificateProfileLatestActiveBundle,
	EventTypeUpdateCertificateRenewalConfig,
	EventTypeUpdateCertificateMetadata,
	EventTypeUpdateCertificateCleanupConfig,
	EventTypeCertificateCleanupCompleted,
	EventTypeDisableCertificateRenewalConfig,
	EventTypeCreateCertificateRequest,
	EventTypeGetCertificateRequest,
	EventTypeGetCertificateFromRequest,
	EventTypeListCertificateRequests,
	EventTypeTriggerCertificateRequestValidation,
	EventTypeCancelCertificateRequest,
	EventTypeAttemptCreateSlackIntegration,
	EventTypeAttemptReinstallSlackIntegration,
	EventTypeGetProjectSlackConfig,
	EventTypeUpdateProjectSlackConfig,
	EventTypeGetSlackIntegration,
	EventTypeUpdateSlackIntegration,
	EventTypeDeleteSlackIntegration,
	EventTypeGetProjectWorkflowIntegrationConfig,
	EventTypeUpdateProjectWorkflowIntegrationConfig,
	EventTypeIntegrationSynced,
	EventTypeCreateCmek,
	EventTypeUpdateCmek,
	EventTypeRotateCmek,
	EventTypeDeleteCmek,
	EventTypeGetCmeks,
	EventTypeGetCmek,
	EventTypeCmekEncrypt,
	EventTypeCmekDecrypt,
	EventTypeCmekSign,
	EventTypeCmekVerify,
	EventTypeCmekGenerateMac,
	EventTypeCmekVerifyMac,
	EventTypeCmekEncapsulate,
	EventTypeCmekDecapsulate,
	EventTypeCmekWrapKey,
	EventTypeCmekUnwrapKey,
	EventTypeCmekListSigningAlgorithms,
	EventTypeCmekGetPublicKey,
	EventTypeCmekGetPrivateKey,
	EventTypeCmekBulkExportPrivateKeys,
	EventTypeCmekBulkImportKeys,
	EventTypeUpdateExternalGroupOrgRoleMappings,
	EventTypeGetExternalGroupOrgRoleMappings,
	EventTypeCreateGroup,
	EventTypeUpdateGroup,
	EventTypeDeleteGroup,
	EventTypeLinkGroupToSubOrg,
	EventTypeUpdateGroupOrgMembership,
	EventTypeUnlinkGroupFromSubOrg,
	EventTypeAddUserToGroup,
	EventTypeRemoveUserFromGroup,
	EventTypeAddIdentityToGroup,
	EventTypeRemoveIdentityFromGroup,
	EventTypeAddGroupToProject,
	EventTypeUpdateGroupProjectMembership,
	EventTypeRemoveGroupFromProject,
	EventTypeRevokeOrgProjectAccess,
	EventTypeGetProjectTemplates,
	EventTypeGetProjectTemplate,
	EventTypeCreateProjectTemplate,
	EventTypeUpdateProjectTemplate,
	EventTypeDeleteProjectTemplate,
	EventTypeGetAppConnections,
	EventTypeGetAvailableAppConnectionsDetails,
	EventTypeGetAppConnection,
	EventTypeCreateAppConnection,
	EventTypeUpdateAppConnection,
	EventTypeDeleteAppConnection,
	EventTypeCreateHsmConnector,
	EventTypeUpdateHsmConnector,
	EventTypeDeleteHsmConnector,
	EventTypeTestHsmConnector,
	EventTypeGetAppConnectionUsage,
	EventTypeMigrateAppConnection,
	EventTypeRotateAppConnectionCredentials,
	EventTypeCreateGithubApp,
	EventTypeDeleteGithubApp,
	EventTypeCreateSharedSecret,
	EventTypeCreateSecretRequest,
	EventTypeDeleteSharedSecret,
	EventTypeReadSharedSecret,
	EventTypeGetSecretSyncs,
	EventTypeGetSecretSync,
	EventTypeCreateSecretSync,
	EventTypeUpdateSecretSync,
	EventTypeDeleteSecretSync,
	EventTypeSecretSyncSyncSecrets,
	EventTypeSecretSyncImportSecrets,
	EventTypeSecretSyncRemoveSecrets,
	EventTypeGetPkiSyncs,
	EventTypeGetPkiSync,
	EventTypeGetPkiSyncCertificates,
	EventTypeCreatePkiSync,
	EventTypeUpdatePkiSync,
	EventTypeDeletePkiSync,
	EventTypePkiSyncSyncCertificates,
	EventTypePkiSyncImportCertificates,
	EventTypePkiSyncRemoveCertificates,
	EventTypePkiSyncHealthCheck,
	EventTypePkiSyncTestHealthCheck,
	EventTypePkiSyncLinkCertificates,
	EventTypePkiSyncUnlinkCertificates,
	EventTypePkiSyncSkipCertificate,
	EventTypePkiSyncSetDefaultCertificate,
	EventTypePkiSyncClearDefaultCertificate,
	EventTypeOidcGroupMembershipMappingAssignUser,
	EventTypeOidcGroupMembershipMappingRemoveUser,
	EventTypeOidcProvisionedPlaceholderAdopted,
	EventTypeSsoUserProfileSynced,
	EventTypeSsoUserEmailSyncSkipped,
	EventTypeCreateKmipClient,
	EventTypeUpdateKmipClient,
	EventTypeDeleteKmipClient,
	EventTypeGetKmipClient,
	EventTypeGetKmipClients,
	EventTypeCreateKmipClientCertificate,
	EventTypeSetupKmip,
	EventTypeGetKmip,
	EventTypeRegisterKmipServer,
	EventTypeKmipServerConnect,
	EventTypeKmipOperationCreate,
	EventTypeKmipOperationGet,
	EventTypeKmipOperationDestroy,
	EventTypeKmipOperationGetAttributes,
	EventTypeKmipOperationActivate,
	EventTypeKmipOperationRevoke,
	EventTypeKmipOperationLocate,
	EventTypeKmipOperationRegister,
	EventTypeGetSecretRotations,
	EventTypeGetSecretRotation,
	EventTypeGetSecretRotationGeneratedCredentials,
	EventTypeCreateSecretRotation,
	EventTypeUpdateSecretRotation,
	EventTypeDeleteSecretRotation,
	EventTypeMoveSecretRotation,
	EventTypeSecretRotationRotateSecrets,
	EventTypeReconcileSecretRotation,
	EventTypeSecretRotationCheckCredentials,
	EventTypeProjectAccessRequest,
	EventTypeMicrosoftTeamsWorkflowIntegrationCreate,
	EventTypeMicrosoftTeamsWorkflowIntegrationDelete,
	EventTypeMicrosoftTeamsWorkflowIntegrationUpdate,
	EventTypeMicrosoftTeamsWorkflowIntegrationCheckInstallationStatus,
	EventTypeMicrosoftTeamsWorkflowIntegrationGetTeams,
	EventTypeMicrosoftTeamsWorkflowIntegrationGet,
	EventTypeMicrosoftTeamsWorkflowIntegrationList,
	EventTypeProjectAssumePrivilegeSessionStart,
	EventTypeProjectAssumePrivilegeSessionEnd,
	EventTypeGetProjectPitCommits,
	EventTypeGetProjectPitCommitAuthors,
	EventTypeGetProjectPitCommitChanges,
	EventTypeGetProjectPitCommitCount,
	EventTypePitRollbackCommit,
	EventTypePitRevertCommit,
	EventTypePitGetFolderState,
	EventTypePitCompareFolderStates,
	EventTypePitProcessNewCommitRaw,
	EventTypeSecretScanningDataSourceList,
	EventTypeSecretScanningDataSourceCreate,
	EventTypeSecretScanningDataSourceUpdate,
	EventTypeSecretScanningDataSourceDelete,
	EventTypeSecretScanningDataSourceGet,
	EventTypeSecretScanningDataSourceTriggerScan,
	EventTypeSecretScanningDataSourceScan,
	EventTypeSecretScanningResourceList,
	EventTypeSecretScanningResourceAdd,
	EventTypeSecretScanningResourceRemove,
	EventTypeSecretScanningScanList,
	EventTypeSecretScanningFindingList,
	EventTypeSecretScanningFindingLocationList,
	EventTypeSecretScanningFindingUpdate,
	EventTypeSecretScanningConfigGet,
	EventTypeSecretScanningConfigUpdate,
	EventTypeUpdateOrg,
	EventTypeUpdateOrgAiConfig,
	EventTypeUpdateOrgSsoSettings,
	EventTypeCreateOidcConfig,
	EventTypeUpdateOidcConfig,
	EventTypeDeleteOidcConfig,
	EventTypeCreateSamlConfig,
	EventTypeUpdateSamlConfig,
	EventTypeDeleteSamlConfig,
	EventTypeCreateLdapConfig,
	EventTypeUpdateLdapConfig,
	EventTypeDeleteLdapConfig,
	EventTypeCreateLdapGroupMap,
	EventTypeDeleteLdapGroupMap,
	EventTypeEnableOrgWideSecretValueTracking,
	EventTypeCreateProject,
	EventTypeUpdateProject,
	EventTypeDeleteProject,
	EventTypeRestoreProject,
	EventTypeCreateProjectRole,
	EventTypeUpdateProjectRole,
	EventTypeDeleteProjectRole,
	EventTypeListProjectRoles,
	EventTypeGetProjectRole,
	EventTypeCreateOrgRole,
	EventTypeUpdateOrgRole,
	EventTypeDeleteOrgRole,
	EventTypeCreateSecretReminder,
	EventTypeGetSecretReminder,
	EventTypeDeleteSecretReminder,
	EventTypeDashboardListSecrets,
	EventTypeDashboardGetSecretValue,
	EventTypeDashboardGetSecretVersionValue,
	EventTypeSearchSecretsByMetadata,
	EventTypeViewInsightsAuthMethods,
	EventTypeViewInsightsSecretsManagementCalendar,
	EventTypeViewInsightsSecretsManagementAccessVolume,
	EventTypeViewInsightsSecretsManagementUnusedAccess,
	EventTypeViewInsightsSecretsManagementOrgAuthMethodDistribution,
	EventTypeViewInsightsSecretsManagementAccessLocations,
	EventTypeViewInsightsSecretsManagementSummary,
	EventTypeViewInsightsSecretsDuplication,
	EventTypeViewInsightsOrgSecretsDuplication,
	EventTypeViewInsightsSecretsManagementCounts,
	EventTypeViewInsightsSecretsManagementUsage,
	EventTypeViewInsightsSecretsManagementProjectWarnings,
	EventTypeCreateAuditReport,
	EventTypeGetAuditReports,
	EventTypeGetAuditReport,
	EventTypeDeleteAuditReport,
	EventTypeCreateOrgAuditReport,
	EventTypeGetOrgAuditReports,
	EventTypeDeleteOrgAuditReport,
	EventTypeViewInsightsPamSummary,
	EventTypeViewInsightsPamSessionActivity,
	EventTypeViewInsightsPamTopActors,
	EventTypeViewInsightsPamResourceBreakdown,
	EventTypeViewInsightsPamRotationCalendar,
	EventTypePamSessionCredentialsGet,
	EventTypePamSessionStart,
	EventTypePamSessionEnd,
	EventTypePamSessionTerminate,
	EventTypePamSessionChunkUpload,
	EventTypePamSessionUploadTokenInvalid,
	EventTypePamAccountTemplateCreate,
	EventTypePamAccountTemplateUpdate,
	EventTypePamAccountTemplateDelete,
	EventTypePamFolderCreate,
	EventTypePamFolderUpdate,
	EventTypePamFolderDelete,
	EventTypeOrgAdminAccessPamFolder,
	EventTypePamProductMemberAdd,
	EventTypePamProductMemberUpdate,
	EventTypePamProductMemberRemove,
	EventTypePamFolderMemberAdd,
	EventTypePamFolderMemberUpdate,
	EventTypePamFolderMemberRemove,
	EventTypePamAccountMemberAdd,
	EventTypePamAccountMemberUpdate,
	EventTypePamAccountMemberRemove,
	EventTypePamAccountAccess,
	EventTypePamAccountCreate,
	EventTypePamAccountUpdate,
	EventTypePamAccountDelete,
	EventTypePamAccountSshCaCreate,
	EventTypePamAccountCredentialsView,
	EventTypePamDiscoverySourceCreate,
	EventTypePamDiscoverySourceUpdate,
	EventTypePamDiscoverySourceDelete,
	EventTypePamDiscoveryScan,
	EventTypePamDiscoveredAccountImport,
	EventTypePamAccountRotateCredentials,
	EventTypePamAccountHeartbeat,
	EventTypePamAccountSetRotationAccount,
	EventTypePamWebAccessSessionTicketCreated,
	EventTypePamAccessRequestCreate,
	EventTypePamDevicePostureCheck,
	EventTypePamAccessRequestReview,
	EventTypePamAccessGrantRevoke,
	EventTypePamApprovalConfigUpdate,
	EventTypeAgentVaultAccessBundleCreate,
	EventTypeAgentVaultAccessBundleUpdate,
	EventTypeAgentVaultAccessBundleDelete,
	EventTypeAgentVaultServiceCreate,
	EventTypeAgentVaultServiceUpdate,
	EventTypeAgentVaultServiceDelete,
	EventTypeAgentVaultVariableCreate,
	EventTypeAgentVaultVariableUpdate,
	EventTypeAgentVaultVariableDelete,
	EventTypeAgentVaultVariableValueView,
	EventTypeAgentVaultOauthVariableConnect,
	EventTypeAgentVaultServiceOauthConnect,
	EventTypeAgentVaultPersonalValuesSet,
	EventTypeAgentVaultPersonalValuesDelete,
	EventTypeAgentVaultSkillCreate,
	EventTypeAgentVaultSkillVersionCreate,
	EventTypeAgentVaultSkillRename,
	EventTypeAgentVaultSkillVersionRestore,
	EventTypeAgentVaultSkillVersionView,
	EventTypeAgentVaultSkillDelete,
	EventTypeAgentVaultHookCreate,
	EventTypeAgentVaultHookUpdate,
	EventTypeAgentVaultHookDelete,
	EventTypeAgentVaultAccessBundleSkillAdd,
	EventTypeAgentVaultAccessBundleSkillRemove,
	EventTypeAgentVaultAccessBundleServiceAdd,
	EventTypeAgentVaultAccessBundleServiceRemove,
	EventTypeAgentVaultSkillsDelivered,
	EventTypeAgentVaultMemberAdd,
	EventTypeAgentVaultMemberUpdate,
	EventTypeAgentVaultMemberRemove,
	EventTypeAgentVaultAccessBundleMemberAdd,
	EventTypeAgentVaultAccessBundleMemberRemove,
	EventTypeAgentVaultServiceMemberAdd,
	EventTypeAgentVaultServiceMemberRemove,
	EventTypeAgentVaultSkillMemberAdd,
	EventTypeAgentVaultSkillMemberRemove,
	EventTypeAgentVaultSessionMint,
	EventTypeAgentVaultSessionUpdate,
	EventTypeAgentVaultSessionRevoke,
	EventTypeAgentVaultDelegationSet,
	EventTypeAgentVaultDelegationDelete,
	EventTypeAgentVaultProxyRegister,
	EventTypeAgentVaultProxyTokenReissue,
	EventTypeAgentVaultProxyTokenRotate,
	EventTypeAgentVaultProxyEnroll,
	EventTypeAgentVaultProxyUpdate,
	EventTypeAgentVaultProxyRevoke,
	EventTypeAgentVaultProxyDelete,
	EventTypeAgentVaultMcpGatewayCreate,
	EventTypeAgentVaultMcpGatewayUpdate,
	EventTypeAgentVaultMcpGatewayTokenRotate,
	EventTypeAgentVaultMcpGatewayRevoke,
	EventTypeAgentVaultMcpGatewayDelete,
	EventTypeAgentVaultSessionLogSettingsUpdate,
	EventTypeAgentVaultAllowedAppsUpdate,
	EventTypeApprovalPolicyCreate,
	EventTypeApprovalPolicyUpdate,
	EventTypeApprovalPolicyDelete,
	EventTypeApprovalPolicyList,
	EventTypeApprovalPolicyGet,
	EventTypeApprovalRequestGet,
	EventTypeApprovalRequestList,
	EventTypeApprovalRequestCreate,
	EventTypeApprovalRequestApprove,
	EventTypeApprovalRequestAutoApprove,
	EventTypeApprovalRequestReject,
	EventTypeApprovalRequestCancel,
	EventTypeApprovalRequestGrantList,
	EventTypeApprovalRequestGrantGet,
	EventTypeApprovalRequestGrantRevoke,
	EventTypePamAccessPolicyBypassed,
	EventTypePamAccessRequestAutoApproved,
	EventTypeAccessApprovalRequestCreate,
	EventTypeAccessApprovalRequestReview,
	EventTypeAccessApprovalRequestRevoke,
	EventTypeAccessApprovalRequestDelegatedDispatchRetry,
	EventTypeAccessApprovalRequestDelegatedDecision,
	EventTypeAccessApprovalRequestCancel,
	EventTypeAccessApprovalRequestUpdate,
	EventTypeViewAuditLogs,
	EventTypeExportAuditLogs,
	EventTypeCreateAcmeAccount,
	EventTypeRetrieveAcmeAccount,
	EventTypeCreateAcmeOrder,
	EventTypeFinalizeAcmeOrder,
	EventTypeDownloadAcmeCertificate,
	EventTypeRespondToAcmeChallenge,
	EventTypePassAcmeChallenge,
	EventTypeAttemptAcmeChallenge,
	EventTypeFailAcmeChallenge,
	EventTypeCreateDynamicSecret,
	EventTypeUpdateDynamicSecret,
	EventTypeDeleteDynamicSecret,
	EventTypeGetDynamicSecret,
	EventTypeListDynamicSecrets,
	EventTypeCreateProxiedService,
	EventTypeUpdateProxiedService,
	EventTypeDeleteProxiedService,
	EventTypeSignAgentProxyIntermediateCa,
	EventTypeCreateDynamicSecretLease,
	EventTypeDeleteDynamicSecretLease,
	EventTypeRenewDynamicSecretLease,
	EventTypeListDynamicSecretLeases,
	EventTypeGetDynamicSecretLease,
	EventTypeCreatePkiDiscovery,
	EventTypeUpdatePkiDiscovery,
	EventTypeDeletePkiDiscovery,
	EventTypeGetPkiDiscovery,
	EventTypeGetPkiDiscoveries,
	EventTypeTriggerPkiDiscoveryScan,
	EventTypeGetPkiInstallation,
	EventTypeGetPkiInstallations,
	EventTypeUpdatePkiInstallation,
	EventTypeDeletePkiInstallation,
	EventTypeCreatePkiSigner,
	EventTypeUpdatePkiSigner,
	EventTypeDeletePkiSigner,
	EventTypeGetPkiSigner,
	EventTypeGetPkiSigners,
	EventTypeGetPkiSignerPublicKey,
	EventTypeGetPkiSigningOperations,
	EventTypeGetPkiSigningOperation,
	EventTypePkiSignerSign,
	EventTypeEnablePkiSigner,
	EventTypeDisablePkiSigner,
	EventTypeReissuePkiSignerCertificate,
	EventTypeRenewPkiSignerCertificate,
	EventTypeRevokePkiSignerCertificate,
	EventTypePkiSignerCertificateRevocationDecided,
	EventTypePkiSignerCertificateRevokedByCa,
	EventTypeImportPkiSignerCertificate,
	EventTypeExportPkiSignerCertificate,
	EventTypeUpdatePkiSignerApprovalPolicy,
	EventTypePkiSignerRequestToSign,
	EventTypePkiSignerPreApproveSigning,
	EventTypePkiSignerRevokeRequest,
	EventTypeAddPkiSignerMember,
	EventTypeUpdatePkiSignerMember,
	EventTypeRemovePkiSignerMember,
	EventTypeScepEnrollment,
	EventTypeScepRenewal,
	EventTypeScepDynamicChallengeGenerated,
	EventTypeMicrosoftAutoenrollmentIssuance,
	EventTypeMicrosoftAutoenrollmentRenewal,
	EventTypeMicrosoftAutoenrollmentRequestRefused,
	EventTypeSecretValidationRuleCreate,
	EventTypeSecretValidationRuleUpdate,
	EventTypeSecretValidationRuleDelete,
	EventTypeExternalMigrationCreate,
	EventTypeExternalMigrationUpdate,
	EventTypeExternalMigrationDelete,
	EventTypeImportVaultSecrets,
	EventTypeCreateOauthClient,
	EventTypeUpdateOauthClient,
	EventTypeDeleteOauthClient,
	EventTypeRotateOauthClientSecret,
	EventTypeOauthClientAuthorize,
	EventTypeOauthClientTokenExchange,
	EventTypeRevokeMcpConnection,
	EventTypeIssueOidcToken,
	EventTypeCreateEmailDomain,
	EventTypeVerifyEmailDomain,
	EventTypeDeleteEmailDomain,
	EventTypeGatewayCreate,
	EventTypeGatewayUpdate,
	EventTypeGatewayDelete,
	EventTypeGatewayEnrollmentTokenCreate,
	EventTypeGatewayEnroll,
	EventTypeGatewayConnect,
	EventTypeResourceAuthMethodLogin,
	EventTypeResourceAuthMethodLoginFailed,
	EventTypeResourceAuthMethodCreate,
	EventTypeResourceAuthMethodUpdate,
	EventTypeResourceAuthMethodRevoke,
	EventTypeRelayCreate,
	EventTypeRelayUpdate,
	EventTypeRelayDelete,
	EventTypeRelayEnrollmentTokenCreate,
	EventTypeKmipServerCreate,
	EventTypeKmipServerUpdate,
	EventTypeKmipServerDelete,
	EventTypeKmipServerEnrollmentTokenCreate,
	EventTypeGatewayPoolCreate,
	EventTypeGatewayPoolUpdate,
	EventTypeGatewayPoolDelete,
	EventTypeGatewayPoolAddMember,
	EventTypeGatewayPoolRemoveMember,
	EventTypeCreateHoneyToken,
	EventTypeUpdateHoneyToken,
	EventTypeRevokeHoneyToken,
	EventTypeDeleteHoneyToken,
	EventTypeTriggerHoneyToken,
	EventTypeCreateProjectFolderGrant,
	EventTypeDeleteProjectFolderGrant,
	EventTypeCreateSecretFolderAccess,
	EventTypeUpdateSecretFolderAccess,
	EventTypeDeleteSecretFolderAccess,
	EventTypeListPkiResourceAccess,
	EventTypeGrantPkiResourceAccess,
	EventTypeUpdatePkiResourceAccess,
	EventTypeRevokePkiResourceAccess,
	EventTypeCreateAlert,
	EventTypeUpdateAlert,
	EventTypeDeleteAlert,
	EventTypeTestAlertChannel,
	EventTypeAlertDeliveryFailed,
	EventTypeCreateAuditLogStream,
	EventTypeUpdateAuditLogStream,
	EventTypeDeleteAuditLogStream,
	EventTypePermissionDenied,
	EventTypeUpdateAuditLogSettings,
	EventTypeIacStateImport,
	EventTypeIacStackDelete,
}
