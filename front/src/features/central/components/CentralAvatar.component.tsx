import { MessagesSquare } from "lucide-react";
import { cn } from "@/lib/utils";

export function CentralAvatar({ className }: { className?: string }) {
  return (
    <span
      data-testid="central-avatar"
      aria-hidden="true"
      className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary", className)}
    >
      <MessagesSquare className="h-3.5 w-3.5" />
    </span>
  );
}
