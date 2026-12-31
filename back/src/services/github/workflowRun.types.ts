export interface WorkflowRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  runAttempt: number;
  event: string;
  url: string;
}
