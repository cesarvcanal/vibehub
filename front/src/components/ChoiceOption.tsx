import * as React from "react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function ChoiceOption({
  label,
  description,
  stacked,
  selected,
  className,
  children,
  ...buttonProps
}: Omit<ButtonProps, "aria-label" | "aria-describedby" | "aria-pressed"> & {
  label: string;
  description?: string;
  stacked: boolean;
  selected?: boolean;
}) {
  const descriptionId = React.useId();
  return (
    <Button
      size="sm"
      variant={selected ? "default" : "outline"}
      className={cn(
        "relative max-w-full overflow-visible text-xs",
        stacked ? "h-auto w-full flex-col items-start gap-0.5 whitespace-normal px-2.5 py-1.5 text-left" : "h-7",
        className,
      )}
      aria-label={label}
      aria-describedby={description ? descriptionId : undefined}
      aria-pressed={selected}
      {...buttonProps}
    >
      <span className={stacked ? "break-words" : "truncate"}>{label}</span>
      {description ? (
        <span id={descriptionId} className={cn("whitespace-pre-line break-words font-normal", selected ? "text-primary-foreground/80" : "text-muted-foreground")}>
          {description}
        </span>
      ) : null}
      {children}
    </Button>
  );
}
