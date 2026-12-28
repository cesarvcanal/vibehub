import * as React from "react";
import type { ViewedImage } from "@/features/attachments/components/ImageViewerDialog.component";
import { useImageViewer } from "@/features/attachments/providers/ImageViewer.provider";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";

interface ChatImageProps extends ViewedImage {
  fallback: React.ReactNode;
  compact?: boolean;
}

export function ChatImage({ src, imagePath, displayName, fallback, compact = false }: ChatImageProps) {
  const t = useT();
  const [broken, setBroken] = React.useState(false);
  const openImage = useImageViewer();
  if (broken) return <>{fallback}</>;
  return (
    <button
      type="button"
      onClick={() => openImage({ src, displayName, imagePath })}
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
  );
}
