import * as React from "react";
import { useAuth } from "@/providers/auth";

const HIDE_DONE_PREFIX = "vibehub.conversations.hideDone.";

function readStoredChoice(storageKey: string): boolean {
  try {
    return localStorage.getItem(storageKey) === "true";
  } catch {
    return false;
  }
}

function writeStoredChoice(storageKey: string, hideDone: boolean): void {
  try {
    localStorage.setItem(storageKey, String(hideDone));
  } catch {
    return;
  }
}

export function useHideDoneConversations(): [boolean, (hideDone: boolean) => void] {
  const { user } = useAuth();
  const storageKey = user ? `${HIDE_DONE_PREFIX}${user.id}` : null;
  const [hideDone, setHideDone] = React.useState(false);

  React.useEffect(() => {
    setHideDone(storageKey ? readStoredChoice(storageKey) : false);
  }, [storageKey]);

  const saveHideDone = (nextHideDone: boolean) => {
    setHideDone(nextHideDone);
    if (storageKey) writeStoredChoice(storageKey, nextHideDone);
  };

  return [hideDone, saveHideDone];
}
