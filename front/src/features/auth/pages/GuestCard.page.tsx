import { UserRound } from "lucide-react";
import { FullScreenLoader } from "@/components/FullScreenLoader";
import { Badge } from "@/components/ui/badge";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CardTerminalView } from "@/features/board/components/CardTerminalView";
import { useGuestSession } from "@/features/auth/hooks/useGuestSession.hook";
import { useT } from "@/i18n";

const stayOnCard = () => undefined;

export function GuestCardPage() {
  const t = useT();
  const { guest, isLoading, isUnavailable } = useGuestSession();

  if (isUnavailable) {
    return (
      <div className="flex min-h-screen items-center justify-center px-6">
        <Card data-testid="guest-unavailable" className="w-full max-w-md">
          <CardHeader>
            <CardTitle>{t("guest.unavailableTitle")}</CardTitle>
            <CardDescription>{t("guest.unavailable")}</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }
  if (isLoading || !guest) return <FullScreenLoader label={t("guest.opening")} />;

  return (
    <div className="flex h-screen w-full flex-col gap-2 overflow-hidden p-3">
      <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge tone="info" title={t("guest.badgeHint")} data-testid="guest-badge">
          <UserRound aria-hidden className="h-3 w-3" />
          {t("guest.badge")}
        </Badge>
        {guest.expiresAt !== null ? (
          <span>{t("guest.expiresAt", { when: new Date(guest.expiresAt).toLocaleString() })}</span>
        ) : null}
      </div>
      <div className="relative min-h-0 flex-1">
        <CardTerminalView project={guest.project} cardId={guest.cardId} guest onBack={stayOnCard} />
      </div>
    </div>
  );
}
