import * as React from "react";
import type { BoardCard } from "@/features/board/api";
import { ConversationFolder } from "@/features/board/components/ConversationFolder.component";
import type { ConversationFolderKind, ConversationGroups } from "@/features/board/rules/conversation.rule";

const FOLDER_ORDER: readonly ConversationFolderKind[] = ["dormant", "finished"];

export function ConversationFolders({
  groups,
  activeCardId,
  activeFolder,
  renderConversation,
}: {
  groups: ConversationGroups;
  activeCardId: string | null;
  activeFolder: ConversationFolderKind | null;
  renderConversation: (card: BoardCard) => React.ReactNode;
}) {
  const [foldersOpenedByHand, setFoldersOpenedByHand] = React.useState<ReadonlySet<ConversationFolderKind>>(new Set());
  const [isActiveFolderCollapsed, setIsActiveFolderCollapsed] = React.useState(false);

  React.useEffect(() => setIsActiveFolderCollapsed(false), [activeCardId]);

  const isFolderOpen = (folder: ConversationFolderKind) =>
    folder === activeFolder ? !isActiveFolderCollapsed : foldersOpenedByHand.has(folder);

  const toggleFolder = (folder: ConversationFolderKind) => {
    const wasOpen = isFolderOpen(folder);
    setFoldersOpenedByHand((openedByHand) => {
      const foldersLeftOpen = new Set(openedByHand);
      if (wasOpen) foldersLeftOpen.delete(folder);
      else foldersLeftOpen.add(folder);
      return foldersLeftOpen;
    });
    if (folder === activeFolder) setIsActiveFolderCollapsed(wasOpen);
  };

  return FOLDER_ORDER.map((folder) =>
    groups[folder].length > 0 ? (
      <ConversationFolder
        key={folder}
        folder={folder}
        conversationCount={groups[folder].length}
        open={isFolderOpen(folder)}
        onToggle={() => toggleFolder(folder)}
      >
        {groups[folder].map(renderConversation)}
      </ConversationFolder>
    ) : null,
  );
}
