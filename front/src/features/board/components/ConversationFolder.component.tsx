import { useId, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import type { ConversationFolderKind } from "@/features/board/rules/conversation.rule";
import { useT } from "@/i18n";

export function ConversationFolder({
  folder,
  conversationCount,
  open,
  onToggle,
  children,
}: {
  folder: ConversationFolderKind;
  conversationCount: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const listId = useId();
  const folderName = t(`conversations.folder.${folder}`);
  return (
    <section className="border-t border-border/40">
      <button
        type="button"
        data-conversation-folder={folder}
        aria-expanded={open}
        aria-controls={listId}
        onClick={onToggle}
        className="flex min-h-11 w-full items-center gap-2 py-1.5 pl-2.5 pr-3 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-card/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring lg:min-h-8"
      >
        <ChevronRight aria-hidden className={cn("h-3.5 w-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="min-w-0 flex-1 truncate">{folderName}</span>{" "}
        <span className="shrink-0 tabular-nums text-muted-foreground/80">{conversationCount}</span>
      </button>
      <ul id={listId} aria-label={folderName} hidden={!open} className="divide-y divide-border/40 border-t border-border/40">
        {open ? children : null}
      </ul>
    </section>
  );
}
