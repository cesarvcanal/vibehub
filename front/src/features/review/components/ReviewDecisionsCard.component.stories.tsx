import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useQueryClient } from "@tanstack/react-query";
import type { Finding, Review, User } from "@/api/types";
import { ME_KEY } from "@/providers/auth";
import { ReviewDecisionsCard } from "@/features/review/components/ReviewDecisionsCard.component";

const REVIEWER: User = { id: "u-rev", username: "cesar", role: "owner" };
const AUTHOR: User = { id: "u-aut", username: "albert", role: "member" };

function SignedIn({ user, children }: { user: User; children: React.ReactNode }) {
  const client = useQueryClient();
  const [ready] = React.useState(() => {
    client.setQueryDefaults(ME_KEY, { staleTime: Infinity });
    client.setQueryData(ME_KEY, user);
    return true;
  });
  return ready ? <>{children}</> : null;
}

const findings: Finding[] = [
  {
    id: "q1", severity: "question", status: "open", introducedInRound: 1,
    title: "Candidato reprovado na triagem volta para a fila quando a vaga é reaberta?",
    problem: "Hoje a reabertura da vaga devolve todos os candidatos para a fila, inclusive quem já foi reprovado. O recrutador vê de novo quem já descartou.",
    answerOptions: [
      "Reprovado fica fora da fila na reabertura; só volta se o recrutador mover à mão",
      "Todos voltam para a fila, com a marca de reprovado na triagem anterior",
      "Perguntar ao recrutador na hora de reabrir a vaga",
    ],
  },
  {
    id: "q2", severity: "question", status: "open", introducedInRound: 1,
    title: "A nota da entrevista pode ser editada depois de enviada?",
    problem: "O PR libera editar a nota sem registro de quem mudou.",
    answerOptions: ["Travar só as notas novas; as antigas seguem editáveis", "Travar todas e refazer o relatório de fevereiro"],
    reviewerReply: "Você pediu para travar a nota enviada, mas o relatório de fevereiro edita notas antigas e pararia de funcionar.",
  },
  {
    id: "s1", severity: "suggestion", status: "open", introducedInRound: 1,
    title: "Mostrar a data da última movimentação no card do candidato",
    problem: "Ajuda o recrutador a achar quem está parado há mais tempo.",
  },
  {
    id: "s2", severity: "suggestion", status: "open", introducedInRound: 1,
    title: "Ordenar a fila pela data de candidatura",
  },
  {
    id: "s3", severity: "suggestion", status: "open", introducedInRound: 1,
    title: "Atalho de teclado para aprovar na triagem",
  },
];

const review: Review = {
  id: "r1", prNumber: 29, phase: "reviewing", round: 1, lastSubmitRound: 1, cardId: "c-author", projectId: "p1",
  prUrl: "https://github.com/multiversoatacado/multi-hire-ai/pull/29", prBranch: "card/triagem", base: "main",
  reviewerUserId: "u-rev", authorUserId: "u-aut", mergerUserId: "u-rev", reviewerCardId: "c-rev",
  findings, log: [], createdAt: 1, updatedAt: 2,
};

const meta = {
  title: "Review/ReviewDecisionsCard",
  component: ReviewDecisionsCard,
  args: { review, onReviewChanged: () => undefined, onReread: () => undefined },
  render: (args) => (
    <div className="mx-auto max-w-3xl">
      <ReviewDecisionsCard {...args} />
    </div>
  ),
} satisfies Meta<typeof ReviewDecisionsCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Revisor: Story = {
  name: "O revisor responde no chat do autor",
  decorators: [(Story) => <SignedIn user={REVIEWER}><Story /></SignedIn>],
};

export const Autor: Story = {
  name: "O autor vê as dúvidas e responde só as sugestões",
  decorators: [(Story) => <SignedIn user={AUTHOR}><Story /></SignedIn>],
};

const loginSuggestions: Finding[] = [
  {
    id: "s-login-1", severity: "suggestion", status: "open", introducedInRound: 1, scope: "pr",
    title: "Validação do e-mail no login repete a do cadastro",
    problem: "A tela de login confere o formato do e-mail com uma expressão própria, igual à que o cadastro já usa. " +
      "Se uma das duas mudar, o login e o cadastro passam a aceitar e-mails diferentes.",
    fix: "Trocar a expressão do login pela validação que o cadastro já exporta, sem mudar o que a tela mostra.",
    recommendation: {
      choice: "leave",
      reason: "Custo limitado: são duas linhas iguais, uma repetição pequena que a regra do projeto tolera.",
    },
  },
  {
    id: "s-login-2", severity: "suggestion", status: "open", introducedInRound: 1, scope: "outside",
    title: "Tentativas de login sem limite no endpoint antigo",
    problem: "O endpoint antigo de login, que este PR não mexe, aceita tentativas de senha sem limite. " +
      "Quem descobrir um e-mail válido pode tentar senhas à vontade.",
    fix: "Aplicar ao endpoint antigo o mesmo limite de 5 tentativas por minuto que o login novo já usa.",
    recommendation: {
      choice: "fix",
      reason: "É uma brecha de segurança real e a correção reaproveita o limite que já existe.",
    },
  },
];

export const SugestoesDoLogin: Story = {
  name: "Caso real: as duas sugestões do login, uma com recomendação de deixar como está e uma fora do PR",
  args: { review: { ...review, findings: loginSuggestions } },
  decorators: [(Story) => <SignedIn user={AUTHOR}><Story /></SignedIn>],
};
