import { CipherScope } from "@infisical/cipher/scope";
import { Loader } from "@infisical/cipher/ui/loader";

import "@app/pages/v4/cipher.css";

import { useV4Appearance } from "./useV4Appearance";
import { useV4AppTheme } from "./useV4Theme";

import "@infisical/cipher/fonts.css";

export const V4PageLoader = () => {
  const { corners, cursor } = useV4Appearance();
  return (
    <CipherScope
      className="flex h-dvh flex-col"
      theme={useV4AppTheme()}
      corners={corners}
      cursor={cursor}
    >
      <Loader size="page" label="Loading" className="flex-1" />
    </CipherScope>
  );
};
