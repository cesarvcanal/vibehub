import type { Meta, StoryObj } from "@storybook/react-vite";
import { FleetChatSkeleton } from "@/features/board/components/FleetChat";
import { AnalysisReportLoading, AnalysisReportPending } from "@/features/review/components/AnalysisReportPlaceholder";

const meta: Meta = {
  title: "Análise de PR/Espera do painel",
  decorators: [(Story) => <div className="w-[420px] rounded-xl border border-border bg-card p-3"><Story /></div>],
};
export default meta;
type Story = StoryObj;

export const ReportPending: Story = {
  name: "Relatório · frota ainda rodando",
  render: () => <AnalysisReportPending />,
};

export const ReportLoading: Story = {
  name: "Relatório · carregando",
  render: () => <AnalysisReportLoading />,
};

export const ConversationLoading: Story = {
  name: "Conversa · carregando",
  render: () => <FleetChatSkeleton />,
};
