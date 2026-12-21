import { AxiosError } from "axios";

import { TDbtErrorResponse } from "../../models/providers/dbt/dbt-connection-types";

export const dbtErrorMessage = (error: AxiosError) => {
  if (error.response?.data) {
    const response = error.response.data as TDbtErrorResponse;
    if (response?.status?.is_success) {
      return null;
    }

    return response?.data?.reason || response?.status?.user_message || response?.status?.developer_message || null;
  }
};
