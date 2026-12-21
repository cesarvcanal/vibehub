import type { DefinitionRequest } from "@/api/types";
import { useT } from "@/i18n";

export function DefinitionRequestOptions({ request }: { request: Pick<DefinitionRequest, "options" | "recommendedOption"> }) {
  const t = useT();
  if (request.options === undefined) {
    return <p className="break-words text-xs leading-snug text-muted-foreground">{t("definitionRequest.openQuestion")}</p>;
  }
  return (
    <ul className="list-inside list-disc space-y-0.5 break-words text-[13px] leading-snug text-foreground">
      {request.options.map((option) => (
        <li key={option}>
          {option}
          {option === request.recommendedOption ? ` ${t("central.pendencies.recommended")}` : null}
        </li>
      ))}
    </ul>
  );
}
