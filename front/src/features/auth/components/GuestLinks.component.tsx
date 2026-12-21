import * as React from "react";
import { Copy, Link2 } from "lucide-react";
import type { GuestLink, GuestLinkDuration } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SELECT_CLASS } from "@/components/ui/select";
import { useGuestLinks } from "@/features/auth/hooks/useGuestLinks.hook";
import { GUEST_LINK_DURATIONS, GUEST_LINK_LABEL_MAX_LENGTH } from "@/features/auth/constants/guestLink.constant";
import type { GuestLinkMcpChoice } from "@/features/auth/types/guestLink.types";
import { useT } from "@/i18n";


export function GuestLinks({ cardId }: { cardId: string }) {
  const t = useT();
  const { links, urlsByLinkId, create, revoke, copyLink } = useGuestLinks(cardId);
  const [label, setLabel] = React.useState("");
  const [mcpChoice, setMcpChoice] = React.useState<GuestLinkMcpChoice>("without");
  const [duration, setDuration] = React.useState<GuestLinkDuration>("7d");
  const activeLinks = links.data ?? [];
  const hasLinkWithoutUrl = activeLinks.some((link) => !urlsByLinkId[link.id]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    create.mutate(
      { withOwnerMcps: mcpChoice === "with", duration, label: label.trim() || undefined },
      { onSuccess: () => setLabel("") },
    );
  };

  return (
    <section data-testid="guest-links" className="space-y-3 border-t border-border/60 pt-4">
      <div className="space-y-1">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          <Link2 aria-hidden className="h-4 w-4" />
          {t("share.link.title")}
        </h3>
        <p className="text-xs text-muted-foreground">{t("share.link.hint")}</p>
      </div>

      <form onSubmit={submit} className="space-y-2">
        <div className="space-y-1">
          <Label htmlFor="guest-link-label">{t("share.link.name")}</Label>
          <Input
            id="guest-link-label"
            value={label}
            maxLength={GUEST_LINK_LABEL_MAX_LENGTH}
            placeholder={t("share.link.namePlaceholder")}
            onChange={(event) => setLabel(event.target.value)}
          />
        </div>
        <div className="grid gap-2">
          <div className="space-y-1">
            <Label htmlFor="guest-link-permission">{t("share.link.permission")}</Label>
            <select
              id="guest-link-permission"
              className={SELECT_CLASS}
              value={mcpChoice}
              onChange={(event) => setMcpChoice(event.target.value as GuestLinkMcpChoice)}
            >
              <option value="without">{t("share.link.withoutMcps")}</option>
              <option value="with">{t("share.link.withMcps")}</option>
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="guest-link-duration">{t("share.link.duration")}</Label>
            <select
              id="guest-link-duration"
              className={SELECT_CLASS}
              value={duration}
              onChange={(event) => setDuration(event.target.value as GuestLinkDuration)}
            >
              {GUEST_LINK_DURATIONS.map((option) => (
                <option key={option} value={option}>{t(`share.link.duration.${option}`)}</option>
              ))}
            </select>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          {mcpChoice === "without" ? t("share.link.withoutMcpsHint") : t("share.link.withMcpsHint")}
        </p>
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={create.isPending}>{t("share.link.create")}</Button>
        </div>
      </form>

      <div className="space-y-2">
        <h4 className="text-xs font-medium text-muted-foreground">{t("share.link.active")}</h4>
        {links.isPending ? (
          <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : activeLinks.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("share.link.none")}</p>
        ) : (
          <ul className="space-y-2">
            {activeLinks.map((link) => (
              <GuestLinkRow
                key={link.id}
                link={link}
                url={urlsByLinkId[link.id]}
                revoking={revoke.isPending}
                onCopy={copyLink}
                onRevoke={() => revoke.mutate(link.id)}
              />
            ))}
          </ul>
        )}
        {hasLinkWithoutUrl ? <p className="text-xs text-muted-foreground">{t("share.link.copyOnlyOnce")}</p> : null}
      </div>
    </section>
  );
}

function GuestLinkRow({ link, url, revoking, onCopy, onRevoke }: {
  link: GuestLink;
  url: string | undefined;
  revoking: boolean;
  onCopy: (url: string) => Promise<void>;
  onRevoke: () => void;
}) {
  const t = useT();
  const permission = link.withOwnerMcps ? t("share.link.withMcps") : t("share.link.withoutMcps");
  const validity = link.expiresAt === null
    ? t("share.link.noExpiry")
    : t("share.link.expires", { when: new Date(link.expiresAt).toLocaleString() });
  return (
    <li data-testid="guest-link-row" className="space-y-2 rounded-lg border border-border/60 px-3 py-2">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="break-words font-medium">{link.label ?? t("share.link.unnamed")}</p>
          <p className="break-words text-xs text-muted-foreground">
            {permission} · {validity} · {t("share.link.createdAt", { when: new Date(link.createdAt).toLocaleString() })}
          </p>
        </div>
        <Button type="button" variant="ghost" size="sm" disabled={revoking} onClick={onRevoke}>
          {t("share.link.revoke")}
        </Button>
      </div>
      {url ? (
        <div className="flex items-center gap-2">
          <Input readOnly value={url} aria-label={t("share.link.copy")} className="h-8 font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
          <Button type="button" size="sm" variant="secondary" onClick={() => void onCopy(url)}>
            <Copy aria-hidden className="mr-1 h-3.5 w-3.5" />
            {t("share.link.copy")}
          </Button>
        </div>
      ) : null}
    </li>
  );
}
