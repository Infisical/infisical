package models

// IsServerAdmin tells whether the user administers this Infisical instance.
func (u *User) IsServerAdmin() bool { return u.rec.SuperAdmin != nil && *u.rec.SuperAdmin }

func (u *User) GrantServerAdmin() {
	granted := true
	u.rec.SuperAdmin = &granted
}

func (u *User) RevokeServerAdmin() {
	revoked := false
	u.rec.SuperAdmin = &revoked
}

// NewFirstServerAdmin is the account that sets the instance up: an accepted, verified server admin who
// signs in by email with the given password hash.
func NewFirstServerAdmin(email, firstName string, lastName *string, hashedPassword string) *User {
	email = NormalizeEmail(email)
	granted, isGhost := true, false
	return &User{rec: Record{
		Email: &email, Username: email, FirstName: &firstName, LastName: lastName, SuperAdmin: &granted,
		IsGhost: isGhost, IsAccepted: &granted, AuthMethods: []AuthMethod{AuthMethodEmail},
		IsEmailVerified: &granted, HashedPassword: &hashedPassword,
	}}
}
