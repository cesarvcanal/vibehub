import type { UserGitIdentity } from "../../auth/userGit.js";
import type { Role } from "../../auth/users.js";
import type { GithubConnection, Project } from "../board/registry.js";
import type { Settings } from "../settings/settings.js";

/**
 * WHOSE identity a card operates with, resolved FIELD BY FIELD — not "the first complete record".
 * Somebody who registered only a connection keeps the install's commit author, and somebody who
 * registered only a name keeps the project's connection; treating the identity as one indivisible
 * record would silently drop half of what was configured.
 *
 * PURE — no vault, no GitHub, no disk. The caller turns `connectionId` into a token.
 */
export interface EffectiveIdentity {
  /** GitHub connection whose token to use. Absent = this install has no GitHub account at all. */
  connectionId?: string;
  ownConnectionRequired?: true;
  name: string;
  email: string;
}

export function resolveIdentity(opts: {
  actor?: UserGitIdentity | null;
  actorRole?: Role;
  project: Pick<Project, "githubConnectionId">;
  settings: Pick<Settings, "git">;
  connections: Pick<GithubConnection, "id">[];
  projectConnectionWithheld?: boolean;
}): EffectiveIdentity {
  const { actor, project, settings, connections } = opts;
  const live = (id?: string | null): string | undefined =>
    id && connections.some((c) => c.id === id) ? id : undefined;
  const ownConnectionId = live(actor?.githubConnectionId);
  const mayUseOnlyOwnConnection = opts.actorRole === "member" || opts.projectConnectionWithheld === true;
  if (mayUseOnlyOwnConnection && ownConnectionId === undefined) {
    return { ownConnectionRequired: true, name: actor?.gitName ?? settings.git.name, email: actor?.gitEmail ?? settings.git.email };
  }
  return {
    // `?? connections[0]?.id` is the SAME last resort the clone uses (github/client.ts
    // resolveConnection): a project that names no connection operates as the first account.
    connectionId: ownConnectionId ?? live(project?.githubConnectionId) ?? connections[0]?.id,
    name: actor?.gitName ?? settings.git.name,
    email: actor?.gitEmail ?? settings.git.email,
  };
}

export const githubIdentity = {
  describeWithheldProjectConnection(): string {
    return (
      "this card has no owner and nobody who still has a user gave it an order, so it cannot push or open a PR with the project's GitHub account " +
      "while a member can work on it: an owner of this vibehub takes the card by giving it an order"
    );
  },

  describeMissingOwnConnection(username: string): string {
    return (
      `${username} has no GitHub account of their own linked on vibehub, so their cards cannot push or open a PR: ` +
      "ask the owner of this vibehub to connect your GitHub account and link it to your user"
    );
  },
};
