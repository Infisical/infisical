export enum EmailDomainStatus {
  Pending = "pending",
  Verified = "verified",
  Expired = "expired"
}

// Clients branch on this name (the Terraform provider hints at domain verification), so treat renames as breaking.
export enum SsoEmailDomainError {
  NotVerified = "SSO_EMAIL_DOMAIN_NOT_VERIFIED"
}
