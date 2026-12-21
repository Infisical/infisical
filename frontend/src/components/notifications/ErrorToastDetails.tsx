import {
  getV4ErrorToastDetails,
  type TForbiddenErrorDetailsProps,
  type TMissingPermissionsDetailsProps,
  type TValidationErrorDetailsProps
} from "./errorToastDetailsModel";

export const ValidationErrorDetails = (props: TValidationErrorDetailsProps) => {
  const Details = getV4ErrorToastDetails()?.ValidationErrorDetails;
  return Details ? <Details {...props} /> : null;
};

export const ForbiddenErrorDetails = (props: TForbiddenErrorDetailsProps) => {
  const Details = getV4ErrorToastDetails()?.ForbiddenErrorDetails;
  return Details ? <Details {...props} /> : null;
};

export const MissingPermissionsDetails = (props: TMissingPermissionsDetailsProps) => {
  const Details = getV4ErrorToastDetails()?.MissingPermissionsDetails;
  return Details ? <Details {...props} /> : null;
};
