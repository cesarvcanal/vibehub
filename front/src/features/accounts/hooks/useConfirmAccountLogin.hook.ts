import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ACCOUNT_USAGE_KEY, isCardUsageKey } from "@/features/board/api";
import { accountLoginService } from "@/features/accounts/services/accountLogin.service";
import type { LoginAccount } from "@/features/accounts/types/loginAccount.types";
import { useT } from "@/i18n";

export function useConfirmAccountLogin() {
  const queryClient = useQueryClient();
  const t = useT();
  return async (account: LoginAccount) => {
    try {
      const { loggedIn } = await accountLoginService.confirmLogin(account.slug);
      if (!loggedIn) return;
    } catch {
      toast.error(t("accounts.loginConfirmFailed", { name: account.name }));
      return;
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ACCOUNT_USAGE_KEY }),
      queryClient.invalidateQueries({ predicate: (query) => isCardUsageKey(query.queryKey) }),
    ]);
  };
}
