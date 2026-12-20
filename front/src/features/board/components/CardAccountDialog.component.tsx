import * as React from "react";
import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { apiErrorMessage } from "@/lib/apiError";
import { ACCOUNTS_KEY, accountLabel, boardApi, projectAccountSlug, type BoardCard, type BoardProject } from "@/features/board/api";
import { resetCardPlanUsage } from "@/features/board/components/PlanUsage";
import { t as translate, useT } from "@/i18n";

const DEFAULT_ACCOUNT_CHOICE = "";

export function CardAccountDialog({
  card,
  project,
  listKey,
  onClose,
}: {
  card: BoardCard;
  project: BoardProject | undefined;
  listKey: QueryKey;
  onClose: () => void;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const currentChoice = card.accountSlug ?? DEFAULT_ACCOUNT_CHOICE;
  const [accountChoice, setAccountChoice] = React.useState(currentChoice);
  const accountsQuery = useQuery({ queryKey: ACCOUNTS_KEY, queryFn: boardApi.listAccounts });
  const inheritedSlug = projectAccountSlug(project);

  const accountMutation = useMutation({
    mutationFn: (accountSlug: string | null) => boardApi.patchCard(card.id, { accountSlug }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: listKey });
      resetCardPlanUsage(queryClient, card.id);
      toast.success(translate("toast.cardAccountSwitched"));
      onClose();
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardAccountSwitchError"))),
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("kanban.accountDialog.title", { title: card.title })}</DialogTitle>
          <DialogDescription>{t("kanban.accountDialog.body")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="card-account">{t("kanban.accountDialog.label")}</Label>
          <select
            id="card-account"
            value={accountChoice}
            onChange={(event) => setAccountChoice(event.target.value)}
            className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 lg:h-9"
          >
            <option value={DEFAULT_ACCOUNT_CHOICE}>
              {inheritedSlug
                ? t("kanban.accountDialog.inherit", { slug: inheritedSlug })
                : t("kanban.accountDialog.default", {
                    label: accountsQuery.data?.defaultLabel || t("kanban.accountDialog.runnerAccount"),
                  })}
            </option>
            {(accountsQuery.data?.accounts ?? []).map((account) => (
              <option key={account.slug} value={account.slug}>
                {accountLabel(account)} ({account.slug})
              </option>
            ))}
          </select>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={accountMutation.isPending}>
            {t("common.cancel")}
          </Button>
          <Button
            disabled={accountMutation.isPending || accountChoice === currentChoice}
            onClick={() => accountMutation.mutate(accountChoice === DEFAULT_ACCOUNT_CHOICE ? null : accountChoice)}
          >
            {accountMutation.isPending ? <Loader2 className="animate-spin" /> : null}
            {t("kanban.accountDialog.switch")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
