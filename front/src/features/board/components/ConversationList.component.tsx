import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ALL_CARDS_KEY, FEATURES_KEY, boardApi, cardsKey, type BoardCard, type BoardProject } from "@/features/board/api";
import { CardAccountDialog } from "@/features/board/components/CardAccountDialog.component";
import { ConversationFolder } from "@/features/board/components/ConversationFolder.component";
import { ConversationRow, type ConversationRowActions } from "@/features/board/components/ConversationRow.component";
import { ShareDialog } from "@/features/board/components/ShareDialog";
import { useConversationActions } from "@/features/board/hooks/useConversationActions.hook";
import { conversationRule, type ConversationFolderKind } from "@/features/board/rules/conversation.rule";
import { useT } from "@/i18n";

const LIST_REFRESH_MS = 2_000;
const FEATURES_STALE_MS = 60_000;
const FOLDER_ORDER: readonly ConversationFolderKind[] = ["dormant", "finished"];
const NO_FOLDERS: ReadonlySet<ConversationFolderKind> = new Set();

export function ConversationList({
  projects,
  selectedProjectId,
  activeCardId,
  canManage,
  onOpenCard,
  onOpenReview,
  onNewConversation,
  onClosePane,
}: {
  projects: BoardProject[];
  selectedProjectId: string | null;
  activeCardId: string | null;
  canManage: boolean;
  onOpenCard: (projectId: string, cardId: string) => void;
  onOpenReview: (projectId: string, cardId: string) => void;
  onNewConversation?: () => void;
  onClosePane?: (cardId: string) => void;
}) {
  const t = useT();
  const listKey = selectedProjectId ? cardsKey(selectedProjectId) : ALL_CARDS_KEY;
  const cardsQuery = useQuery({
    queryKey: listKey,
    queryFn: () => (selectedProjectId ? boardApi.listCards(selectedProjectId) : boardApi.listAllCards()),
    refetchInterval: LIST_REFRESH_MS,
  });
  const featuresQuery = useQuery({ queryKey: FEATURES_KEY, queryFn: boardApi.features, staleTime: FEATURES_STALE_MS });

  const [search, setSearch] = React.useState("");
  const [handOpenedFolders, setHandOpenedFolders] = React.useState<{
    projectId: string | null;
    folders: ReadonlySet<ConversationFolderKind>;
  }>({ projectId: selectedProjectId, folders: NO_FOLDERS });
  const [cardIdOfCollapsedFolder, setCardIdOfCollapsedFolder] = React.useState<string | null>(null);
  const [renamingCardId, setRenamingCardId] = React.useState<string | null>(null);
  const [titleDraft, setTitleDraft] = React.useState("");
  const [sharedCard, setSharedCard] = React.useState<BoardCard | null>(null);
  const [cardToDelete, setCardToDelete] = React.useState<BoardCard | null>(null);
  const [cardToSwitchAccount, setCardToSwitchAccount] = React.useState<BoardCard | null>(null);
  const [renamedCardId, setRenamedCardId] = React.useState<string | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!renamedCardId) return;
    const renamedRow = Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-conversation-row]") ?? []).find(
      (row) => row.dataset.conversationRow === renamedCardId,
    );
    renamedRow?.querySelector("a")?.focus();
    setRenamedCardId(null);
  }, [renamedCardId]);

  const projectNameById = new Map(projects.map((project) => [project.id, project.name]));
  const cardsOfKnownProjects = (cardsQuery.data ?? []).filter((card) => projectNameById.has(card.projectId));
  const conversations = conversationRule.listConversations(cardsOfKnownProjects, search);
  const conversationGroups = conversationRule.groupConversations(conversations);
  const isSearching = conversationRule.normalizeSearchText(search) !== "";
  const activeCard = cardsOfKnownProjects.find((card) => card.id === activeCardId);
  const activeFolder = activeCard ? conversationRule.readFolder(activeCard) : null;

  const foldersOpenedByHand = handOpenedFolders.projectId === selectedProjectId ? handOpenedFolders.folders : NO_FOLDERS;
  const isFolderOpen = (folder: ConversationFolderKind) =>
    foldersOpenedByHand.has(folder) || (folder === activeFolder && cardIdOfCollapsedFolder !== activeCardId);

  const toggleFolder = (folder: ConversationFolderKind) => {
    const wasOpen = isFolderOpen(folder);
    const holdsActiveCard = folder === activeFolder;
    const foldersLeftOpen = new Set(foldersOpenedByHand);
    if (wasOpen) foldersLeftOpen.delete(folder);
    else if (!holdsActiveCard) foldersLeftOpen.add(folder);
    setHandOpenedFolders({ projectId: selectedProjectId, folders: foldersLeftOpen });
    if (holdsActiveCard) setCardIdOfCollapsedFolder(wasOpen ? activeCardId : null);
  };

  const conversationActions = useConversationActions({
    listKey,
    cards: cardsOfKnownProjects,
    activeCardId,
    onLeaveCard: (card) => onOpenCard(card.projectId, card.id),
    onClosePane,
  });

  const saveTitleDraft = (card: BoardCard) => {
    const title = titleDraft.trim();
    setRenamingCardId(null);
    if (title && title !== card.title) conversationActions.renameCard(card, title);
  };

  const rowActions: ConversationRowActions = {
    onOpen: (card) => onOpenCard(card.projectId, card.id),
    onOpenReview: (card) => onOpenReview(card.projectId, card.id),
    onRename: (card) => {
      setTitleDraft(card.title);
      setRenamingCardId(card.id);
    },
    onPause: conversationActions.pauseCard,
    onRestart: conversationActions.restartCard,
    onHibernate: conversationActions.hibernateCard,
    onFinish: conversationActions.finishCard,
    onSwitchAccount: setCardToSwitchAccount,
    onToggleLock: conversationActions.toggleCardLock,
    onShare: setSharedCard,
    onDelete: setCardToDelete,
  };

  const renderConversation = (card: BoardCard) =>
    renamingCardId === card.id ? (
      <li key={card.id} className="px-2.5 py-2">
        <Input
          aria-label={t("sidebar.renameCard")}
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          value={titleDraft}
          onChange={(event) => setTitleDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== "Escape") return;
            if (event.key === "Enter") saveTitleDraft(card);
            else setRenamingCardId(null);
            setRenamedCardId(card.id);
          }}
          onBlur={() => saveTitleDraft(card)}
          className="h-8 text-sm"
        />
      </li>
    ) : (
      <ConversationRow
        key={card.id}
        card={card}
        projectName={selectedProjectId ? undefined : projectNameById.get(card.projectId)}
        active={card.id === activeCardId}
        now={cardsQuery.dataUpdatedAt}
        doneRetentionDays={featuresQuery.data?.doneRetentionDays}
        canManage={canManage}
        deleting={conversationActions.deletingCardIds.has(card.id)}
        actions={rowActions}
      />
    );

  return (
    <section aria-label={t("conversations.list")} className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-2 border-b border-border/60 p-2.5">
        {onNewConversation ? (
          <Button className="w-full justify-center" size="sm" title={t("board.newCardHint")} onClick={onNewConversation}>
            <Plus /> {t("conversations.new")}
          </Button>
        ) : null}
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label={t("conversations.search")}
            placeholder={t("conversations.search")}
            className="h-8 pl-8 text-sm"
          />
        </div>
      </div>

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {cardsQuery.isPending ? (
          <div role="status" aria-label={t("common.loading")} className="flex justify-center py-6">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : cardsQuery.isError && !cardsQuery.data ? (
          <div role="alert" className="space-y-2 px-3 py-4 text-sm text-muted-foreground">
            <p>{t("conversations.loadError")}</p>
            <Button size="sm" variant="outline" onClick={() => void cardsQuery.refetch()}>
              {t("common.tryAgain")}
            </Button>
          </div>
        ) : conversations.length === 0 ? (
          <p className="px-3 py-4 text-sm leading-relaxed text-muted-foreground">
            {cardsOfKnownProjects.length === 0
              ? t(selectedProjectId ? "conversations.empty" : "conversations.emptyAll")
              : t("conversations.noMatch")}
          </p>
        ) : isSearching ? (
          <ul className="divide-y divide-border/40">{conversations.map(renderConversation)}</ul>
        ) : (
          <>
            {conversationGroups.active.length > 0 ? (
              <ul className="divide-y divide-border/40">{conversationGroups.active.map(renderConversation)}</ul>
            ) : null}
            {FOLDER_ORDER.map((folder) =>
              conversationGroups[folder].length > 0 ? (
                <ConversationFolder
                  key={folder}
                  folder={folder}
                  conversationCount={conversationGroups[folder].length}
                  open={isFolderOpen(folder)}
                  onToggle={() => toggleFolder(folder)}
                >
                  {conversationGroups[folder].map(renderConversation)}
                </ConversationFolder>
              ) : null,
            )}
          </>
        )}
      </div>

      {sharedCard ? (
        <ShareDialog
          kind="card"
          targetId={sharedCard.id}
          title={sharedCard.title}
          open
          onOpenChange={(open) => !open && setSharedCard(null)}
        />
      ) : null}

      {cardToSwitchAccount ? (
        <CardAccountDialog
          card={cardToSwitchAccount}
          project={projects.find((project) => project.id === cardToSwitchAccount.projectId)}
          listKey={listKey}
          onClose={() => setCardToSwitchAccount(null)}
        />
      ) : null}

      <Dialog open={Boolean(cardToDelete)} onOpenChange={(open) => !open && setCardToDelete(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("kanban.deleteCard.title", { title: cardToDelete?.title })}</DialogTitle>
            <DialogDescription>{t("kanban.deleteCard.body")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCardToDelete(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (cardToDelete) conversationActions.deleteCard(cardToDelete);
                setCardToDelete(null);
              }}
            >
              {t("common.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
