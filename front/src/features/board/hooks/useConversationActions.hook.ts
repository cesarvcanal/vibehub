import * as React from "react";
import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiErrorMessage } from "@/lib/apiError";
import { boardApi, type BoardCard } from "@/features/board/api";
import { nextPosition } from "@/features/board/lib/board";
import { t as translate } from "@/i18n";

interface ConversationActionsInput {
  listKey: QueryKey;
  cards: BoardCard[];
  activeCardId: string | null;
  onLeaveCard: (card: BoardCard) => void;
  onClosePane?: (cardId: string) => void;
}

export function useConversationActions({ listKey, cards, activeCardId, onLeaveCard, onClosePane }: ConversationActionsInput) {
  const queryClient = useQueryClient();

  const saveCardInList = (updatedCard: BoardCard) => {
    queryClient.setQueryData<BoardCard[]>(listKey, (listedCards) =>
      listedCards?.map((listedCard) => (listedCard.id === updatedCard.id ? updatedCard : listedCard)),
    );
    void queryClient.invalidateQueries({ queryKey: listKey });
  };

  const leaveEndedSession = (endedCard: BoardCard) => {
    if (endedCard.id === activeCardId) onLeaveCard(endedCard);
    onClosePane?.(endedCard.id);
  };

  const renameMutation = useMutation({
    mutationFn: ({ cardId, title }: { cardId: string; title: string }) => boardApi.patchCard(cardId, { title }),
    onSuccess: saveCardInList,
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardRenameError"))),
  });

  const pauseMutation = useMutation({
    mutationFn: (cardId: string) => boardApi.pauseCard(cardId),
    onSuccess: (pausedCard) => {
      saveCardInList(pausedCard);
      toast.success(translate("toast.cardPaused"));
      leaveEndedSession(pausedCard);
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardPauseError"))),
  });

  const restartMutation = useMutation({
    mutationFn: (cardId: string) => boardApi.restartCard(cardId),
    onSuccess: () => toast.success(translate("toast.cardRestarting")),
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardRestartError"))),
  });

  const hibernateMutation = useMutation({
    mutationFn: (cardId: string) => boardApi.hibernateCard(cardId),
    onSuccess: (hibernatedCard) => {
      saveCardInList(hibernatedCard);
      toast.success(translate("toast.cardHibernated"));
      leaveEndedSession(hibernatedCard);
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardHibernateError"))),
  });

  const moveMutation = useMutation({
    mutationFn: ({ cardId, column, position }: { cardId: string; column: BoardCard["column"]; position: number }) =>
      boardApi.patchCard(cardId, { column, position }),
    onSuccess: saveCardInList,
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardMoveError"))),
  });

  const lockMutation = useMutation({
    mutationFn: ({ cardId, locked }: { cardId: string; locked: boolean }) => boardApi.patchCard(cardId, { locked }),
    onSuccess: (lockedCard, { locked }) => {
      saveCardInList(lockedCard);
      toast.success(translate(locked ? "toast.cardLocked" : "toast.cardUnlocked"));
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardLockError"))),
  });

  const [deletingCardIds, setDeletingCardIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const deleteMutation = useMutation({
    mutationFn: (card: BoardCard) => boardApi.deleteCard(card.id),
    onMutate: (card) => setDeletingCardIds((deleting) => new Set(deleting).add(card.id)),
    onSettled: (_result, _error, card) =>
      setDeletingCardIds((deleting) => new Set([...deleting].filter((cardId) => cardId !== card.id))),
    onSuccess: (result, card) => {
      queryClient.setQueryData<BoardCard[]>(listKey, (listedCards) =>
        listedCards?.filter((listedCard) => listedCard.id !== card.id),
      );
      void queryClient.invalidateQueries({ queryKey: listKey });
      leaveEndedSession(card);
      if (result.incomplete?.length) {
        toast.warning(translate("toast.cardDeletedPartial", { steps: result.incomplete.join(", ") }));
      } else {
        toast.success(translate("toast.cardDeleted"));
      }
    },
    onError: (error) => toast.error(apiErrorMessage(error, translate("toast.cardDeleteError"))),
  });

  return {
    deletingCardIds,
    renameCard: (card: BoardCard, title: string) => renameMutation.mutate({ cardId: card.id, title }),
    pauseCard: (card: BoardCard) => pauseMutation.mutate(card.id),
    hibernateCard: (card: BoardCard) => hibernateMutation.mutate(card.id),
    deleteCard: (card: BoardCard) => deleteMutation.mutate(card),
    toggleCardLock: (card: BoardCard) => lockMutation.mutate({ cardId: card.id, locked: !card.locked }),
    restartCard: (card: BoardCard) => {
      if (card.status === "working" && !window.confirm(translate("confirm.restartWorking"))) return;
      restartMutation.mutate(card.id);
    },
    finishCard: (card: BoardCard) => {
      const previousPlace = { cardId: card.id, column: card.column, position: card.position ?? 0 };
      const projectCards = cards.filter((listedCard) => listedCard.projectId === card.projectId);
      moveMutation.mutate({ cardId: card.id, column: "done", position: nextPosition(projectCards, "done") });
      toast.success(translate("toast.cardFinished", { title: card.title }), {
        action: { label: translate("common.undo"), onClick: () => moveMutation.mutate(previousPlace) },
      });
      if (card.id === activeCardId) onLeaveCard(card);
    },
  };
}
