export function writeAgentLauncher(app: string, version: string): {
  format: number;
  protocol: string;
  version: string;
  executable: string;
  executableSha256: string;
  aotSha256: string;
};
