export type PullRequestTestMerge = { openedAt: number } & ({ mergeable: true; testMergeSha: string } | { mergeable: false | null });
