import type { Meta, StoryObj } from "@storybook/react-vite";
import { CardTile } from "@/features/board/components/CardTile";
import type { BoardCard } from "@/features/board/api";

const HIBERNATED_CARD: BoardCard = {
  id: "c1",
  projectId: "p1",
  title: "Conferência de sangrias: divergência no fechamento do caixa",
  column: "waiting",
  position: 0,
  tmuxSession: "card-c1",
  worktreeSlug: "conferencia-de-sangrias-c1",
  createdAt: 1,
  openedAt: 1,
  hibernatedAt: 2,
};

const meta = {
  title: "Board/Card parado",
  render: ({ cards, width }) => (
    <div className="flex flex-col gap-2" style={{ width }}>
      {cards.map((card) => (
        <CardTile key={card.id} card={card} onOpen={() => undefined} />
      ))}
    </div>
  ),
} satisfies Meta<{ cards: BoardCard[]; width: number }>;
export default meta;
type Story = StoryObj<typeof meta>;

const CARDS_IN_ONE_COLUMN: BoardCard[] = [
  { ...HIBERNATED_CARD, id: "c1", title: "Hibernado, ainda com as dependências" },
  { ...HIBERNATED_CARD, id: "c2", idleCleanup: { cleanedAt: 3, dependenciesRemoved: true } },
  { ...HIBERNATED_CARD, id: "c3", title: "Limpo só dos temporários", idleCleanup: { cleanedAt: 3, dependenciesRemoved: false } },
  { ...HIBERNATED_CARD, id: "c4", title: "Pausando", column: "paused", hibernatedAt: null },
];

export const DependenciesRemoved: Story = { name: "Dependências removidas, na coluna", args: { cards: CARDS_IN_ONE_COLUMN, width: 300 } };
export const DependenciesRemovedNarrow: Story = { name: "Dependências removidas, coluna estreita", args: { cards: CARDS_IN_ONE_COLUMN, width: 200 } };
