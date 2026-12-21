import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { guestLinkService } from "@/features/auth/services/guestLink.service";
import { guestLinkRule } from "@/features/auth/rules/guestLink.rule";
import { Paths } from "@/lib/paths";

export const GUEST_ME_KEY = ["guest", "me"] as const;

export function useGuestSession() {
  const [token] = React.useState(() => guestLinkRule.readTokenFromHash(window.location.hash));

  React.useEffect(() => {
    if (window.location.hash) window.history.replaceState(null, "", Paths.GUEST);
  }, []);

  const exchange = useQuery({
    queryKey: ["guest", "session", token],
    queryFn: () => guestLinkService.openSession(token ?? ""),
    enabled: token !== null,
    retry: false,
    staleTime: Infinity,
    gcTime: Infinity,
  });

  const exchanged = token === null || exchange.isSuccess;
  const guest = useQuery({
    queryKey: GUEST_ME_KEY,
    queryFn: guestLinkService.readGuest,
    enabled: exchanged,
    retry: false,
    refetchInterval: 60_000,
  });

  const isLoading = (token !== null && exchange.isPending) || (exchanged && guest.isPending);
  const isUnavailable = exchange.isError || guest.isError;
  return { guest: guest.data, isLoading, isUnavailable };
}
