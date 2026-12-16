import type { FindingScope } from "@/api/types";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { useT } from "@/i18n";

const SCOPE_TONE: Record<FindingScope, BadgeTone> = { outside: "warn", pr: "muted" };

export function FindingScopeBadge({ scope }: { scope: FindingScope }) {
  const t = useT();
  return (
    <Badge tone={SCOPE_TONE[scope]} className="px-1.5 py-0 text-[10px] font-normal">
      {t(`review.finding.scope.${scope}`)}
    </Badge>
  );
}
