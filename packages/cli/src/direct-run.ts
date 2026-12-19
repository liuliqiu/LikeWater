/**
 * True when argv[1] points at the LikeWater CLI entry (dist script, src script,
 * or the `likewater` bin shim). Paths are normalized to forward slashes so
 * Windows backslash paths (e.g. `C:\...\@likewater\cli\dist\index.js`) match.
 */
export function isDirectRun(argv1: string | undefined): boolean {
  if (argv1 === undefined) return false;
  const normalized = argv1.replace(/\\/g, "/");
  return (
    normalized.endsWith("likewater") ||
    normalized.endsWith("cli/dist/index.js") ||
    normalized.endsWith("cli/src/index.ts")
  );
}
