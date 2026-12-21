import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PersonName } from "@/api/types";
import { projectDeciderKey } from "@/features/central/constants/definitionRequestQuery.constant";
import { definitionRequestService } from "@/features/central/services/definitionRequest.service";

export type ProjectDeciderState =
  | { status: "loading" }
  | { status: "failed"; error: unknown; retry: () => void }
  | {
      status: "ready";
      decider: PersonName | null;
      candidates: PersonName[];
      saving: boolean;
      saveError: unknown;
      setDecider: (userId: string | null) => void;
    };

export function useProjectDecider(projectId: string): ProjectDeciderState {
  const queryClient = useQueryClient();
  const decider = useQuery({ queryKey: projectDeciderKey(projectId), queryFn: () => definitionRequestService.readDecider(projectId) });
  const save = useMutation({
    mutationFn: (userId: string | null) => definitionRequestService.setDecider(projectId, userId),
    onSuccess: (saved) => queryClient.setQueryData(projectDeciderKey(projectId), saved),
  });

  if (decider.isError) return { status: "failed", error: decider.error, retry: () => void decider.refetch() };
  if (decider.data === undefined) return { status: "loading" };
  return {
    status: "ready",
    decider: decider.data.decider,
    candidates: decider.data.candidates,
    saving: save.isPending,
    saveError: save.isError ? save.error : null,
    setDecider: save.mutate,
  };
}
