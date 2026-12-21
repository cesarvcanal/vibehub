import { useT } from "@/i18n";

export function DefinitionBlockingMark() {
  const t = useT();
  return (
    <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-destructive">
      {t("definitionRequest.blocksNow")}
    </span>
  );
}
