import * as React from "react";
import { useQueryClient, type Query } from "@tanstack/react-query";
import { toast } from "sonner";
import { ACCOUNT_USAGE_KEY } from "@/features/board/api";
import { accountLoginService } from "@/features/accounts/services/accountLogin.service";
import type { LoginAccount } from "@/features/accounts/types/loginAccount.types";
import { useT } from "@/i18n";

const isCardUsageQuery = (query: Query) => {
  const [scope, entity, , reading] = query.queryKey;
  return scope === "board" && entity === "card" && reading === "usage";
};

export function useConfirmAccountLogin() {
  const queryClient = useQueryClient();
  const t = useT();
  return React.useCallback(
    async (account: LoginAccount) => {
      try {
        await accountLoginService.confirmLogin(account.slug);
      } catch {
        toast.error(t("accounts.loginConfirmFailed", { name: account.name }));
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ACCOUNT_USAGE_KEY }),
        queryClient.invalidateQueries({ predicate: isCardUsageQuery }),
      ]);
    },
    [queryClient, t],
  );
}
