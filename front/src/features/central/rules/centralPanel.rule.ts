import type { AwaitingAnswersProject, CentralPendency, CentralTask, CentralTaskState } from "@/api/types";

export type CentralTaskTone = "awaiting_owner" | "working" | "queued" | "closed";

export interface CentralTaskGroups {
  open: CentralTask[];
  closed: CentralTask[];
}

const TASK_TONE: Record<CentralTaskState, CentralTaskTone> = {
  waiting_owner: "awaiting_owner",
  ready_for_review: "awaiting_owner",
  working: "working",
  queued: "queued",
  delivered: "closed",
  cancelled: "closed",
};

const OPEN_STATE_ORDER: readonly CentralTaskState[] = ["waiting_owner", "ready_for_review", "working", "queued"];

export const centralPanelRule = {
  listOpenPendencies(pendencies: readonly CentralPendency[]): CentralPendency[] {
    const openPendencies = pendencies.filter((pendency) => pendency.state === "open");
    return openPendencies.sort((older, newer) => older.createdAt - newer.createdAt);
  },

  countAwaitingAnswers(projects: readonly Pick<AwaitingAnswersProject, "pendencies" | "requests">[]): number {
    return projects.reduce((total, project) => total + project.pendencies.length + project.requests.length, 0);
  },

  readTaskTone(state: CentralTaskState): CentralTaskTone {
    return TASK_TONE[state];
  },

  groupTasks(tasks: readonly CentralTask[]): CentralTaskGroups {
    const latestChangeFirst = (left: CentralTask, right: CentralTask) => right.updatedAt - left.updatedAt;
    const openTasks = tasks.filter((task) => centralPanelRule.readTaskTone(task.state) !== "closed");
    const closedTasks = tasks.filter((task) => centralPanelRule.readTaskTone(task.state) === "closed");
    return {
      open: openTasks.sort(
        (left, right) => OPEN_STATE_ORDER.indexOf(left.state) - OPEN_STATE_ORDER.indexOf(right.state) || latestChangeFirst(left, right),
      ),
      closed: closedTasks.sort(latestChangeFirst),
    };
  },
};
