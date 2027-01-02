import type { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { TTelemetryUserAuthMethod } from "./shared";

export type HubSpotSignupMethod = TTelemetryUserAuthMethod | "invite";

// A value analytics can group on. attributionSource stays as it is, "Team Invite" included, for the queries built on it.
export enum SignupSource {
  TeamInvite = "team_invite",
  SelfServe = "self_serve"
}

// Whether the person typed the attribution or the sign-up flow already knew it, so a measure can count or exclude
// invites.
export enum SignupAttributionType {
  UserProvided = "user_provided",
  SystemDerived = "system_derived"
}

export type TUserSignedUpEvent = {
  event: TelemetryEventType.UserSignedUp;
  properties: {
    username: string;
    email: string;
    attributionSource?: string;
    attributionType?: SignupAttributionType;
    signupSource?: SignupSource;
    signupMethod?: string;
  };
};

export type TSignupProductSelectedEvent = {
  event: TelemetryEventType.SignupProductSelected;
  properties: {
    product: string;
  };
};

// One per signup; TSignupProductSelectedEvent is the per-product breakdown. $set_once also writes the selection on the
// person, for cohorts.
export type TSignupProductsSubmittedEvent = {
  event: TelemetryEventType.SignupProductsSubmitted;
  properties: {
    products: string[];
    productCount: number;
    isExploring: boolean;
    $set_once: {
      signupProducts: string[];
      signupProductCount: number;
      signupIsExploring: boolean;
    };
  };
};

export type TSignupLaunchDestinationSelectedEvent = {
  event: TelemetryEventType.SignupLaunchDestinationSelected;
  properties: {
    launchDestination: string;
  };
};

export type TSignupAttributionProvidedEvent = {
  event: TelemetryEventType.SignupAttributionProvided;
  properties: {
    attributionSource: string;
    attributionType?: SignupAttributionType;
  };
};

export type TSignUpTelemetryEvent =
  | TUserSignedUpEvent
  | TSignupProductSelectedEvent
  | TSignupProductsSubmittedEvent
  | TSignupLaunchDestinationSelectedEvent
  | TSignupAttributionProvidedEvent;
