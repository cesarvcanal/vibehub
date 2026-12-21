import type { CentralPendencyReply } from "@/api/types";

export interface PendencyReplyControls {
  replyId: string;
  sendingReply: CentralPendencyReply | null;
  disabled: boolean;
  onReply: (reply: CentralPendencyReply) => void;
}
