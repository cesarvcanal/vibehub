import * as React from "react";
import { ImageViewerDialog } from "@/features/attachments/components/ImageViewerDialog.component";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";

interface ChatImageProps {
  src: string;
  path: string;
  displayName: string;
  fallback: React.ReactNode;
  compact?: boolean;
  children?: React.ReactNode;
}

export function ChatImage({ src, path, displayName, fallback, compact = false, children }: ChatImageProps) {
  const t = useT();
  const [broken, setBroken] = React.useState(false);
  const [viewerOpen, setViewerOpen] = React.useState(false);
  if (broken) return <>{fallback}</>;
  return (
    <>
      {children}
      <button
        type="button"
        onClick={() => setViewerOpen(true)}
        title={t("chat.viewAttachedImage")}
        className={cn("w-fit cursor-zoom-in", compact ? "mr-1 mt-1 inline-block align-top" : "block")}
      >
        <img
          src={src}
          alt={displayName}
          title={displayName}
          data-testid="chat-image"
          loading="lazy"
          onError={() => setBroken(true)}
          className={cn(
            "max-w-full rounded-md border border-border/70 object-contain",
            compact ? "h-16 w-auto" : "max-h-64",
          )}
        />
      </button>
      <ImageViewerDialog
        open={viewerOpen}
        onOpenChange={setViewerOpen}
        src={src}
        displayName={displayName}
        runnerPath={path}
      />
    </>
  );
}
