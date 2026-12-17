import { isV4Href } from "@app/helpers/v4Bridge";

import { classicErrorToastDetails } from "./ClassicErrorToastDetails";
import {
  getV4ErrorToastDetails,
  type TForbiddenErrorDetailsProps,
  type TMissingPermissionsDetailsProps,
  type TValidationErrorDetailsProps
} from "./errorToastDetailsModel";

const renderers = () => {
  const v4ErrorToastDetails = getV4ErrorToastDetails();
  return v4ErrorToastDetails && isV4Href(window.location.pathname)
    ? v4ErrorToastDetails
    : classicErrorToastDetails;
};

export const ValidationErrorDetails = (props: TValidationErrorDetailsProps) => {
  const { ValidationErrorDetails: Details } = renderers();
  return <Details {...props} />;
};

export const ForbiddenErrorDetails = (props: TForbiddenErrorDetailsProps) => {
  const { ForbiddenErrorDetails: Details } = renderers();
  return <Details {...props} />;
};

export const MissingPermissionsDetails = (props: TMissingPermissionsDetailsProps) => {
  const { MissingPermissionsDetails: Details } = renderers();
  return <Details {...props} />;
};
