type Snapshot = {sha256: string; files: Record<string, string>};
type PendingBuild = {
  schema: number; version: string; inputs: Snapshot;
  git: {commit: string | null; dirty: boolean | null};
  flutter: Record<string, string>; buildArguments: string[]; startedAt: string;
};
type BuildReceipt = PendingBuild & {payload: Snapshot; completedAt: string};
export function beginBuild(root: string, sdk: Record<string, unknown>): PendingBuild;
export function completeBuild(root: string): BuildReceipt;
export function verifyBuild(root: string, candidate?: string): BuildReceipt;
