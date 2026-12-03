export enum UserEncryption {
  V1 = 1,
  V2 = 2
}

export type TUpdateUserEmailDTO = {
  userId: string;
  newEmail: string;
};

export type TVerifyCurrentEmailOTPDTO = {
  userId: string;
  otpCode: string;
};
