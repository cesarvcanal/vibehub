import * as React from "react";
import { ImageViewerDialog, type SendChatMessage, type ViewedImage } from "@/features/attachments/components/ImageViewerDialog.component";

type OpenImage = (image: ViewedImage) => void;

const ImageViewerContext = React.createContext<OpenImage | null>(null);

export function useImageViewer(): OpenImage {
  const openImage = React.useContext(ImageViewerContext);
  if (!openImage) throw new Error("useImageViewer needs an ImageViewerProvider");
  return openImage;
}

interface ImageViewerProviderProps {
  sendChatMessage?: SendChatMessage;
  children: React.ReactNode;
}

export function ImageViewerProvider({ sendChatMessage, children }: ImageViewerProviderProps) {
  const [image, setImage] = React.useState<ViewedImage | null>(null);
  const [open, setOpen] = React.useState(false);
  const openImage = React.useCallback((nextImage: ViewedImage) => {
    setImage(nextImage);
    setOpen(true);
  }, []);
  return (
    <ImageViewerContext.Provider value={openImage}>
      {children}
      {image ? (
        <ImageViewerDialog key={image.src} image={image} open={open} onOpenChange={setOpen} sendChatMessage={sendChatMessage} />
      ) : null}
    </ImageViewerContext.Provider>
  );
}
