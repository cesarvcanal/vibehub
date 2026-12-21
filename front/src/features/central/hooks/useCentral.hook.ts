import { useQuery } from "@tanstack/react-query";
import type { Card } from "@/api/types";
import { FEATURES_KEY, boardApi } from "@/features/board/api";
import { centralService } from "@/features/central/services/central.service";

const FEATURES_STALE_MS = 60_000;

export type CentralState =
  | { status: "loading" }
  | { status: "failed"; error: unknown; retry: () => void }
  | { status: "chatUnavailable" }
  | { status: "ready"; central: Card };

export function useCentral(projectId: string): CentralState {
  const central = useQuery({
    queryKey: ["central", projectId],
    queryFn: () => centralService.ensureCentral(projectId),
    staleTime: 0,
    gcTime: 0,
  });
  const features = useQuery({ queryKey: FEATURES_KEY, queryFn: boardApi.features, staleTime: FEATURES_STALE_MS });

  if (central.isError) return { status: "failed", error: central.error, retry: () => void central.refetch() };
  if (features.isError) return { status: "failed", error: features.error, retry: () => void features.refetch() };
  if (central.data === undefined || features.data === undefined) return { status: "loading" };
  if (!features.data.sdkChat) return { status: "chatUnavailable" };
  return { status: "ready", central: central.data };
}
