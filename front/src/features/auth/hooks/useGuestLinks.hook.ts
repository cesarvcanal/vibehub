import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { GuestLinkDuration, SessionChange } from "@/api/types";
import { apiErrorMessage } from "@/lib/apiError";
import { copyText } from "@/features/board/lib/terminalZoom";
import { guestLinkService } from "@/features/auth/services/guestLink.service";
import { guestLinkRule } from "@/features/auth/rules/guestLink.rule";
import { t as translate } from "@/i18n";

export const guestLinksKey = (cardId: string) => ["guest-links", cardId] as const;

const SESSION_CHANGE_TOAST: Partial<Record<SessionChange, string>> = {
  restarted: "share.link.restarted",
  pending: "share.link.pending",
};

export function useGuestLinks(cardId: string) {
  const queryClient = useQueryClient();
  const [urlsByLinkId, setUrlsByLinkId] = React.useState<Record<string, string>>({});
  const links = useQuery({ queryKey: guestLinksKey(cardId), queryFn: () => guestLinkService.listLinks(cardId) });

  const copyLink = async (url: string): Promise<void> => {
    if (await copyText(url)) toast.success(translate("share.link.copied"));
    else toast.error(translate("share.link.copyFailed"));
  };

  const create = useMutation({
    mutationFn: (input: { withOwnerMcps: boolean; duration: GuestLinkDuration; label?: string }) =>
      guestLinkService.createLink(cardId, input),
    onSuccess: (created) => {
      const url = guestLinkRule.buildGuestUrl(window.location.origin, created.token);
      setUrlsByLinkId((previous) => ({ ...previous, [created.link.id]: url }));
      void queryClient.invalidateQueries({ queryKey: guestLinksKey(cardId) });
      toast.success(translate("share.link.created"));
      const sessionToast = SESSION_CHANGE_TOAST[created.session];
      if (sessionToast) toast.info(translate(sessionToast));
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });

  const revoke = useMutation({
    mutationFn: (linkId: string) => guestLinkService.revokeLink(cardId, linkId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: guestLinksKey(cardId) });
      toast.success(translate("share.link.revoked"));
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });

  return { links, urlsByLinkId, create, revoke, copyLink };
}
