import { Paths } from "@/lib/paths";

export const guestLinkRule = {
  buildGuestUrl: (origin: string, token: string): string => `${origin}${Paths.GUEST}#${token}`,
  readTokenFromHash: (hash: string): string | null => {
    const token = hash.replace(/^#/, "");
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  },
};
