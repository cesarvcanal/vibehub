import { del, get, post } from "@/lib/api";
import type { CreatedGuestLinkResponse, GuestLink, GuestLinkDuration, GuestLinksResponse, GuestMeResponse } from "@/api/types";

const linksPath = (cardId: string) => `/cards/${encodeURIComponent(cardId)}/guest-links`;

export const guestLinkService = {
  listLinks: (cardId: string): Promise<GuestLink[]> => get<GuestLinksResponse>(linksPath(cardId)).then((body) => body.links),
  createLink: (cardId: string, input: { withOwnerMcps: boolean; duration: GuestLinkDuration; label?: string }) =>
    post<CreatedGuestLinkResponse>(linksPath(cardId), input),
  revokeLink: (cardId: string, linkId: string) => del<{ ok: true; removed: boolean }>(`${linksPath(cardId)}/${encodeURIComponent(linkId)}`),
  openSession: (token: string) => post<{ cardId: string }>("/guest/session", { token }),
  readGuest: () => get<GuestMeResponse>("/guest/me").then((body) => body.guest),
};
