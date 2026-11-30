import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { apiErrorMessage } from "@/lib/apiError";
import { t as translate } from "@/i18n";
import { writeLocation } from "@/features/board/lib/board";
import { Paths } from "@/lib/paths";
import type { PlatformFailureInvestigation } from "@/api/types";
import { PLATFORM_FAILURES_KEY, platformFailuresApi } from "../api";

const LEAVE_ANIMATION_MS = 200;

export function useFailureActions(failureId: string, { leavesListOnSuccess }: { leavesListOnSuccess: boolean }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [isLeaving, setLeaving] = React.useState(false);
  const refreshFailures = () => void queryClient.invalidateQueries({ queryKey: PLATFORM_FAILURES_KEY });
  const leaveList = () => {
    if (!leavesListOnSuccess) return refreshFailures();
    setLeaving(true);
    setTimeout(refreshFailures, LEAVE_ANIMATION_MS);
  };
  const openInvestigationCard = ({ card }: PlatformFailureInvestigation) =>
    navigate(`${Paths.BOARD}?${writeLocation({ projectId: card.projectId, cardId: card.id })}`);
  const announceInvestigationStarted = (investigation: PlatformFailureInvestigation) =>
    toast.success(translate("platformFailures.investigationStarted", { title: investigation.card.title }), {
      action: {
        label: translate("platformFailures.openInvestigationCard"),
        onClick: () => openInvestigationCard(investigation),
      },
    });
  const investigate = useMutation({
    mutationFn: () => platformFailuresApi.investigate(failureId),
    onSuccess: (investigation) => {
      announceInvestigationStarted(investigation);
      leaveList();
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  const openOngoingInvestigation = useMutation({
    mutationFn: () => platformFailuresApi.investigate(failureId),
    onSuccess: (investigation) => {
      if (investigation.isNewInvestigation) announceInvestigationStarted(investigation);
      openInvestigationCard(investigation);
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  const dismiss = useMutation({
    mutationFn: () => platformFailuresApi.dismiss(failureId),
    onSuccess: leaveList,
    onError: (error) => toast.error(apiErrorMessage(error)),
  });
  const isBusy = investigate.isPending || openOngoingInvestigation.isPending || dismiss.isPending;
  return { investigate, openOngoingInvestigation, dismiss, isBusy, isLeaving };
}
