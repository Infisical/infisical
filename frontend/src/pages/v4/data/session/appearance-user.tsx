import { useV4AppearanceUser } from "../../useV4Appearance";
import { useV4Session } from "./contract";

export const V4AppearanceUser = () => {
  useV4AppearanceUser(useV4Session().user.id);
  return null;
};
