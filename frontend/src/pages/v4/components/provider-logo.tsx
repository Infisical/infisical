import { Media } from "@infisical/cipher/ui/item";

import { ProviderIcon } from "./provider-icon";

export function ProviderLogo({ icon, alt }: { icon: string; alt: string }) {
  return (
    <Media variant="logo" size="md">
      <ProviderIcon icon={icon} alt={alt} size="fill" />
    </Media>
  );
}
