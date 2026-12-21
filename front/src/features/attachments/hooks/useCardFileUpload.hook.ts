import * as React from "react";
import { toast } from "sonner";
import { UPLOAD_MAX_BYTES, boardApi } from "@/features/board/api";
import { UploadStalledError } from "@/features/board/lib/uploadWatchdog";
import { t as translate } from "@/i18n";
import { apiErrorMessage } from "@/lib/apiError";

export interface CardFileUpload {
  uploadFile: (file: File) => Promise<string | null>;
  uploadAttachment: (file: File) => Promise<string | null>;
}

export function useCardFileUpload(cardId: string): CardFileUpload {
  const uploadFileWith = React.useCallback(
    async (file: File, announceWait: boolean): Promise<string | null> => {
      if (file.size > UPLOAD_MAX_BYTES) {
        toast.error(translate("cardView.fileTooBig"));
        return null;
      }
      const pending = announceWait ? toast.loading(translate("cardView.uploadingFile")) : null;
      try {
        const { path } = await boardApi.uploadCardFile(cardId, file);
        return path;
      } catch (error) {
        toast.error(
          error instanceof UploadStalledError
            ? translate("cardView.uploadStalled")
            : apiErrorMessage(error, translate("cardView.uploadError")),
        );
        return null;
      } finally {
        if (pending !== null) toast.dismiss(pending);
      }
    },
    [cardId],
  );
  const uploadFile = React.useCallback((file: File) => uploadFileWith(file, true), [uploadFileWith]);
  const uploadAttachment = React.useCallback((file: File) => uploadFileWith(file, false), [uploadFileWith]);
  return { uploadFile, uploadAttachment };
}
