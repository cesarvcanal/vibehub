import { post } from "@/lib/api";
import type { AccountLoginConfirmResponse } from "@/api/types";

export const accountLoginService = {
  confirmLogin: (accountSlug: string) =>
    post<AccountLoginConfirmResponse>(`/accounts/${encodeURIComponent(accountSlug)}/login/confirm`),
};
