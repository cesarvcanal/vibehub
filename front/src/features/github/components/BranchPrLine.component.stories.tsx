import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import type { BranchPr, CardBranchPr } from "@/api/types";
import { cardBranchPrKey } from "@/features/github/hooks/useCardBranchPr.hook";
import { BranchPrLine } from "@/features/github/components/BranchPrLine.component";

const OPEN_PR: BranchPr = {
  number: 46, title: "fix(cadastro): telefone aceita DDD com parênteses", url: "https://github.com/acme/erp/pull/46",
  state: "open", head: "wellesley-mussolini/fix-issue-46", base: "dev", checks: { state: "pending", passed: 1, total: 3 },
};

const VARIANTS: { cardId: string; answer: CardBranchPr }[] = [
  { cardId: "open", answer: { kind: "sourceBranch", pr: OPEN_PR } },
  { cardId: "work", answer: { kind: "workBranch", pr: { ...OPEN_PR, state: "draft", checks: { state: "passed", passed: 3, total: 3 } } } },
  {
    cardId: "long",
    answer: {
      kind: "sourceBranch",
      pr: {
        ...OPEN_PR,
        number: 1287,
        title: "feat(estoque/pedido-abastecimento): cancelar pedido aprovado, concluir aprovação interrompida e avisar o comprador no grupo",
        checks: { state: "failed", passed: 5, total: 9 },
      },
    },
  },
  { cardId: "merged", answer: { kind: "sourceBranch", pr: { ...OPEN_PR, state: "merged" } } },
  { cardId: "closed", answer: { kind: "sourceBranch", pr: { ...OPEN_PR, state: "closed", checks: undefined } } },
];

function SeededLines() {
  const client = useQueryClient();
  const [ready] = React.useState(() => {
    VARIANTS.forEach(({ cardId, answer }) => client.setQueryData(cardBranchPrKey(cardId), answer));
    return true;
  });
  return ready ? (
    <div className="flex w-[520px] flex-col gap-3">
      {VARIANTS.map(({ cardId }) => <BranchPrLine key={cardId} cardId={cardId} cardPrUrls={[]} active />)}
    </div>
  ) : null;
}

const meta: Meta<typeof SeededLines> = { title: "github/BranchPrLine", component: SeededLines };
export default meta;

export const States: StoryObj<typeof SeededLines> = {};
