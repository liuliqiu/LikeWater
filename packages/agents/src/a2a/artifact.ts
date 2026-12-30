import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeA2APart } from "./types.js";

const DEFAULT_MAX_ARTIFACT_BYTES = 1_048_576;

export interface A2AArtifactLandingOptions {
  /** Directory to write artifacts into (runs/<trace>/handoff/<id>/artifacts). */
  artifactDir: string;
  maxArtifactBytes?: number;
  /** Max total bytes across all artifacts for this handoff. */
  maxTotalArtifactBytes?: number;
  /** Allowed remote hosts for url/http artifact downloads (empty = no downloads). */
  allowedArtifactHosts?: readonly string[];
  allowInsecureLocalhost?: boolean;
  /** Optional fetch override for tests. */
  fetchImpl?: typeof fetch;
}

export interface LandedA2AArtifact {
  label: string;
  /** Path of the landed file, when materialized. */
  path?: string;
  sha256?: string;
  bytes?: number;
  mediaType?: string;
  /** Original remote URL when the artifact referenced one (not downloaded). */
  remoteUrl?: string;
  /** Set when the artifact could not be landed safely. */
  skippedReason?: string;
}

export interface A2AArtifactPartLike {
  artifactId?: string;
  name?: string;
  description?: string;
  parts?: unknown[];
  metadata?: Record<string, unknown>;
}

export class A2AArtifactSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "A2AArtifactSecurityError";
  }
}

/**
 * Sanitize an artifact filename. Rejects path traversal, absolute paths,
 * empty/dot names and control characters. Returns a safe basename.
 */
export function sanitizeArtifactFilename(raw: string | undefined, fallback: string): string {
  const candidate = (raw ?? "").trim();
  if (candidate.length === 0) return fallback;
  if (candidate.includes("\0")) {
    throw new A2AArtifactSecurityError("artifact filename contains NUL byte");
  }
  if (path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate)) {
    throw new A2AArtifactSecurityError(`artifact filename must be relative: ${candidate}`);
  }
  if (candidate.split(/[\\/]/).some((part) => part === "..")) {
    throw new A2AArtifactSecurityError(`artifact filename escapes target directory: ${candidate}`);
  }
  const base = path.basename(candidate.replace(/\\/g, "/"));
  const safe = base.replace(/[^A-Za-z0-9._-]/g, "_");
  if (safe.length === 0 || safe === "." || safe === "..") return fallback;
  return safe.slice(0, 120);
}

function uniquePath(dir: string, filename: string, used: Set<string>): string {
  let candidate = filename;
  let counter = 1;
  while (used.has(candidate) || fs.existsSync(path.join(dir, candidate))) {
    const ext = path.extname(filename);
    const stem = filename.slice(0, filename.length - ext.length);
    candidate = `${stem}-${counter}${ext}`;
    counter += 1;
  }
  used.add(candidate);
  return path.join(dir, candidate);
}

/** Check a remote URL is http/https and within the allowed host list. */
export function validateArtifactUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
  allowInsecureLocalhost = false,
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `invalid artifact URL: ${rawUrl}` };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: `unsupported artifact URL scheme "${parsed.protocol}"` };
  }
  if (parsed.protocol === "http:") {
    const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
    if (!loopback || !allowInsecureLocalhost) {
      return { ok: false, reason: `artifact URL must use https (got http for ${parsed.hostname})` };
    }
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = allowedHosts.map((h) => h.toLowerCase());
  if (!allowed.includes(host)) {
    return {
      ok: false,
      reason: `artifact host ${host} not in allowedArtifactHosts [${allowed.join(", ")}]`,
    };
  }
  return { ok: true, url: parsed };
}

function writeWithin(dir: string, filename: string, data: Buffer, used: Set<string>): string {
  fs.mkdirSync(dir, { recursive: true });
  const target = uniquePath(dir, filename, used);
  const resolvedDir = path.resolve(dir);
  const resolvedTarget = path.resolve(target);
  if (resolvedTarget !== resolvedDir && !resolvedTarget.startsWith(`${resolvedDir}${path.sep}`)) {
    throw new A2AArtifactSecurityError("artifact path escapes artifact directory");
  }
  fs.writeFileSync(resolvedTarget, data);
  return resolvedTarget;
}

/**
 * Safely land A2A artifacts (data parts and allowed-URL downloads) into a
 * restricted directory. Never executes files. Enforces per-file and total
 * size limits, path traversal protection and a host allowlist.
 */
export async function landA2AArtifacts(
  artifacts: A2AArtifactPartLike[],
  options: A2AArtifactLandingOptions,
): Promise<LandedA2AArtifact[]> {
  const maxBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const maxTotal = options.maxTotalArtifactBytes ?? maxBytes * 4;
  const allowedHosts = options.allowedArtifactHosts ?? [];
  const used = new Set<string>();
  const landed: LandedA2AArtifact[] = [];
  let totalBytes = 0;
  const fetchFn = options.fetchImpl ?? fetch;

  for (let i = 0; i < artifacts.length; i += 1) {
    const artifact = artifacts[i]!;
    const label = artifact.name?.trim() || artifact.artifactId || `artifact-${i + 1}`;
    const parts = Array.isArray(artifact.parts) ? artifact.parts : [];
    for (let p = 0; p < parts.length; p += 1) {
      const normalized = normalizeA2APart(parts[p]);
      let fallbackName: string;
      try {
        fallbackName = sanitizeArtifactFilename(
          normalized.filename ??
            artifact.name ??
            artifact.artifactId ??
            `artifact-${i + 1}-${p + 1}`,
          `artifact-${i + 1}-${p + 1}.bin`,
        );
      } catch (error) {
        landed.push({
          label,
          skippedReason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      if (normalized.data !== undefined) {
        const data = Buffer.from(JSON.stringify(normalized.data), "utf8");
        if (data.length > maxBytes) {
          landed.push({
            label,
            bytes: data.length,
            mediaType: normalized.mediaType,
            skippedReason: `artifact exceeds maxArtifactBytes (${data.length} > ${maxBytes})`,
          });
          continue;
        }
        if (totalBytes + data.length > maxTotal) {
          landed.push({
            label,
            bytes: data.length,
            skippedReason: `artifact exceeds total artifact size budget (${maxTotal} bytes)`,
          });
          continue;
        }
        const safeName = fallbackName.endsWith(".json") ? fallbackName : `${fallbackName}.json`;
        let landedPath: string;
        try {
          landedPath = writeWithin(options.artifactDir, safeName, data, used);
        } catch (error) {
          landed.push({
            label,
            bytes: data.length,
            skippedReason: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        totalBytes += data.length;
        landed.push({
          label,
          path: landedPath,
          sha256: crypto.createHash("sha256").update(data).digest("hex"),
          bytes: data.length,
          mediaType: normalized.mediaType ?? "application/json",
        });
        continue;
      }

      if (normalized.rawBase64 !== undefined) {
        let data: Buffer;
        try {
          data = Buffer.from(normalized.rawBase64, "base64");
        } catch {
          landed.push({ label, skippedReason: "artifact base64 payload is invalid" });
          continue;
        }
        if (data.length > maxBytes) {
          landed.push({
            label,
            bytes: data.length,
            skippedReason: `artifact exceeds maxArtifactBytes (${data.length} > ${maxBytes})`,
          });
          continue;
        }
        if (totalBytes + data.length > maxTotal) {
          landed.push({
            label,
            bytes: data.length,
            skippedReason: "artifact exceeds total size budget",
          });
          continue;
        }
        let landedPath: string;
        try {
          landedPath = writeWithin(options.artifactDir, fallbackName, data, used);
        } catch (error) {
          landed.push({
            label,
            skippedReason: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        totalBytes += data.length;
        landed.push({
          label,
          path: landedPath,
          sha256: crypto.createHash("sha256").update(data).digest("hex"),
          bytes: data.length,
          ...(normalized.mediaType ? { mediaType: normalized.mediaType } : {}),
        });
        continue;
      }

      if (normalized.url !== undefined) {
        const check = validateArtifactUrl(
          normalized.url,
          allowedHosts,
          options.allowInsecureLocalhost ?? false,
        );
        if (!check.ok) {
          landed.push({
            label,
            remoteUrl: normalized.url,
            skippedReason: check.reason,
          });
          continue;
        }
        try {
          const response = await fetchFn(check.url.toString(), { method: "GET" });
          if (!response.ok) {
            landed.push({
              label,
              remoteUrl: normalized.url,
              skippedReason: `artifact download failed (HTTP ${response.status})`,
            });
            continue;
          }
          const contentLength = response.headers.get("content-length");
          if (contentLength && Number(contentLength) > maxBytes) {
            landed.push({
              label,
              remoteUrl: normalized.url,
              bytes: Number(contentLength),
              skippedReason: `artifact exceeds maxArtifactBytes (${contentLength} > ${maxBytes})`,
            });
            continue;
          }
          const buffer = Buffer.from(await response.arrayBuffer());
          if (buffer.length > maxBytes) {
            landed.push({
              label,
              remoteUrl: normalized.url,
              bytes: buffer.length,
              skippedReason: `artifact exceeds maxArtifactBytes (${buffer.length} > ${maxBytes})`,
            });
            continue;
          }
          if (totalBytes + buffer.length > maxTotal) {
            landed.push({
              label,
              remoteUrl: normalized.url,
              skippedReason: "artifact exceeds total size budget",
            });
            continue;
          }
          const landedPath = writeWithin(options.artifactDir, fallbackName, buffer, used);
          totalBytes += buffer.length;
          landed.push({
            label,
            path: landedPath,
            remoteUrl: normalized.url,
            sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
            bytes: buffer.length,
            ...(normalized.mediaType ? { mediaType: normalized.mediaType } : {}),
          });
        } catch (error) {
          landed.push({
            label,
            remoteUrl: normalized.url,
            skippedReason: `artifact download failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
        continue;
      }

      if (normalized.text !== undefined) {
        const data = Buffer.from(normalized.text, "utf8");
        if (data.length > maxBytes) {
          landed.push({
            label,
            bytes: data.length,
            skippedReason: `artifact exceeds maxArtifactBytes (${data.length} > ${maxBytes})`,
          });
          continue;
        }
        if (totalBytes + data.length > maxTotal) {
          landed.push({
            label,
            bytes: data.length,
            skippedReason: "artifact exceeds total size budget",
          });
          continue;
        }
        const safeName = fallbackName.includes(".") ? fallbackName : `${fallbackName}.txt`;
        const landedPath = writeWithin(options.artifactDir, safeName, data, used);
        totalBytes += data.length;
        landed.push({
          label,
          path: landedPath,
          sha256: crypto.createHash("sha256").update(data).digest("hex"),
          bytes: data.length,
          mediaType: normalized.mediaType ?? "text/plain",
        });
      }
    }
  }
  return landed;
}

/**
 * Copy landed artifact files into the workspace (only for targets the policy
 * allows to write there), never overwriting files outside the workspace.
 * Untrusted artifacts are copied, never executed.
 */
export function materializeArtifactsIntoWorkspace(input: {
  landed: readonly LandedA2AArtifact[];
  workspaceDir: string;
}): { copied: string[]; refused: string[] } {
  const copied: string[] = [];
  const refused: string[] = [];
  const root = path.resolve(input.workspaceDir);
  for (const artifact of input.landed) {
    if (!artifact.path) continue;
    const filename = sanitizeArtifactFilename(path.basename(artifact.path), "artifact.bin");
    const dest = path.resolve(root, filename);
    if (!dest.startsWith(`${root}${path.sep}`)) {
      refused.push(artifact.label);
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(artifact.path, dest);
    copied.push(filename);
  }
  return { copied, refused };
}
