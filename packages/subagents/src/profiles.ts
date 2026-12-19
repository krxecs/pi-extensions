import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOL_NAMES, isWithinTrustedBase } from "./definitions.js";
import { isObjectLike } from "./object.js";
import { RunFailure } from "./service.js";
import type { Profile } from "./transport.js";

/** Maximum file size in bytes considered when reading a prompt profile template. */
export const PROFILE_MAX_BYTES = 512 * 1024;
/** Pi 1.7.0 valid thinking levels accepted in file-backed profiles. */
export const VALID_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const THINKING_LEVEL_SET = new Set<string>(VALID_THINKING_LEVELS);
const BUILTIN_TOOL_SET = new Set<string>(BUILTIN_TOOL_NAMES);
const SUPPORTED_SUBAGENT_KEYS = new Set(["model", "thinking", "tools"]);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const FRONTMATTER_HEADER = /^---(?:\r?\n|$)/;
const FRONTMATTER_CLOSE = /\r?\n---(?:\r?\n|$)/;
const SUBAGENT_KEY_LINE = /^subagent[ \t]*:/m;
const PROFILE_NAME_MAX_LENGTH = 256;

export type FileProfileSource = "project" | "user";

export type ProfileIdentity = {
  kind: "file";
  name: string;
  source: FileProfileSource;
  path: string;
  sha256: string;
};

export type ProfileDiagnostic = {
  profile: string;
  source: FileProfileSource;
  path: string;
  field: string;
  message: string;
};

export type ResolvedFileProfile = {
  name: string;
  description?: string;
  identity: ProfileIdentity;
  profile: Profile;
};

export type ResolvedProfiles = {
  profiles: Record<string, Profile>;
  fileProfiles: Map<string, ResolvedFileProfile>;
  diagnostics: Map<string, ProfileDiagnostic>;
};

export type ResolveProfilesOptions = {
  hostProfiles: Record<string, Profile>;
  discoverPromptProfiles?: boolean;
  cwd: string;
  projectTrusted: boolean;
  includeProject: boolean;
};

type ScannedEntry =
  | { kind: "ordinary" }
  | { kind: "valid"; resolved: ResolvedFileProfile }
  | { kind: "invalid"; diagnostic: ProfileDiagnostic };

export function formatProfileDiagnostic(diagnostic: ProfileDiagnostic): string {
  return `Invalid subagent profile in ${diagnostic.path} (field ${diagnostic.field}): ${diagnostic.message}`;
}

export function profileDiagnosticFailure(
  diagnostic: ProfileDiagnostic,
  code: RunFailure["code"] = "invalid_request",
): RunFailure {
  return new RunFailure(code, formatProfileDiagnostic(diagnostic), {
    file: diagnostic.path,
    field: diagnostic.field,
    profile: diagnostic.profile,
    source: diagnostic.source,
  });
}

export function isProfileIdentity(value: unknown): value is ProfileIdentity {
  if (!isObjectLike(value)) return false;
  return (
    Object.keys(value).length === 5 &&
    value.kind === "file" &&
    typeof value.name === "string" &&
    value.name.length >= 1 &&
    value.name.length <= PROFILE_NAME_MAX_LENGTH &&
    (value.source === "project" || value.source === "user") &&
    typeof value.path === "string" &&
    value.path.length >= 1 &&
    typeof value.sha256 === "string" &&
    SHA256_HEX.test(value.sha256)
  );
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stripBomString(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function extractRawFrontmatterBlock(rawText: string): string | null {
  const withoutBom = stripBomString(rawText);
  if (!FRONTMATTER_HEADER.test(withoutBom)) return null;
  const headerEnd = withoutBom.indexOf("\n");
  if (headerEnd === -1) return null;
  const rest = withoutBom.slice(headerEnd);
  const closeMatch = FRONTMATTER_CLOSE.exec(rest);
  if (!closeMatch) return null;
  return rest.slice(1, closeMatch.index);
}

function invalidDiagnostic(
  profile: string,
  source: FileProfileSource,
  filePath: string,
  field: string,
  message: string,
): ScannedEntry {
  return { kind: "invalid", diagnostic: { profile, source, path: filePath, field, message } };
}

function parseProfileFile(
  name: string,
  source: FileProfileSource,
  filePath: string,
  bytes: Buffer,
  cwd: string,
): ScannedEntry {
  const text = bytes.toString("utf8");
  const rawBlock = extractRawFrontmatterBlock(text);
  if (rawBlock === null) return { kind: "ordinary" };
  let frontmatter: Record<string, unknown>;
  let body: string;
  try {
    const parsed = parseFrontmatter(text);
    if (!isObjectLike(parsed.frontmatter)) {
      if (SUBAGENT_KEY_LINE.test(rawBlock)) {
        return invalidDiagnostic(
          name,
          source,
          filePath,
          "frontmatter",
          "frontmatter must be a YAML mapping",
        );
      }
      return { kind: "ordinary" };
    }
    frontmatter = parsed.frontmatter;
    body = parsed.body;
  } catch (error) {
    if (SUBAGENT_KEY_LINE.test(rawBlock)) {
      const detail = error instanceof Error ? error.message : "failed to parse YAML frontmatter";
      return invalidDiagnostic(name, source, filePath, "frontmatter", detail);
    }
    return { kind: "ordinary" };
  }
  if (!Object.hasOwn(frontmatter, "subagent")) return { kind: "ordinary" };
  const rawSubagent = frontmatter.subagent;
  let subagent: Record<string, unknown>;
  if (rawSubagent === null) {
    // In YAML, a bare `subagent:` key with no value parses as null; treat it as an empty opt-in mapping.
    subagent = {};
  } else if (isObjectLike(rawSubagent)) {
    subagent = rawSubagent;
  } else {
    return invalidDiagnostic(
      name,
      source,
      filePath,
      "subagent",
      "must be a mapping (use `subagent: {}` for defaults)",
    );
  }
  for (const key of Object.keys(subagent)) {
    if (!SUPPORTED_SUBAGENT_KEYS.has(key)) {
      return invalidDiagnostic(
        name,
        source,
        filePath,
        `subagent.${key}`,
        `unsupported setting "${key}" (supported: model, thinking, tools)`,
      );
    }
  }
  const args: string[] = [];
  if (Object.hasOwn(subagent, "model") && subagent.model !== undefined) {
    const model = subagent.model;
    if (
      typeof model !== "string" ||
      model.length < 1 ||
      model.length > 256 ||
      model.trim() !== model ||
      model.startsWith("-") ||
      /[\0\r\n]/.test(model)
    ) {
      return invalidDiagnostic(
        name,
        source,
        filePath,
        "subagent.model",
        "must be a non-empty model string without leading '-' or whitespace padding",
      );
    }
    args.push("--model", model);
  }
  if (Object.hasOwn(subagent, "thinking") && subagent.thinking !== undefined) {
    const thinking = subagent.thinking;
    if (typeof thinking !== "string" || !THINKING_LEVEL_SET.has(thinking)) {
      return invalidDiagnostic(
        name,
        source,
        filePath,
        "subagent.thinking",
        `must be one of: ${VALID_THINKING_LEVELS.join(", ")}`,
      );
    }
    args.push("--thinking", thinking);
  }
  if (Object.hasOwn(subagent, "tools") && subagent.tools !== undefined) {
    const tools = subagent.tools;
    if (!Array.isArray(tools)) {
      return invalidDiagnostic(
        name,
        source,
        filePath,
        "subagent.tools",
        "must be an array of built-in tool names (use [] for no tools)",
      );
    }
    const seen = new Set<string>();
    for (const entry of tools) {
      if (typeof entry !== "string" || !BUILTIN_TOOL_SET.has(entry)) {
        return invalidDiagnostic(
          name,
          source,
          filePath,
          "subagent.tools",
          `unsupported tool ${JSON.stringify(entry)} (supported: ${BUILTIN_TOOL_NAMES.join(", ")})`,
        );
      }
      if (seen.has(entry)) {
        return invalidDiagnostic(
          name,
          source,
          filePath,
          "subagent.tools",
          `duplicate tool "${entry}"`,
        );
      }
      seen.add(entry);
    }
    if (tools.length === 0) {
      args.push("--no-tools");
    } else {
      args.push("--tools", (tools as string[]).join(","));
    }
  }
  const description =
    typeof frontmatter.description === "string" && frontmatter.description.length > 0
      ? frontmatter.description
      : undefined;
  const profile: Profile = {
    cwd,
    ...(args.length > 0 ? { args } : {}),
    ...(body.length > 0 ? { appendSystemPrompt: body } : {}),
  };
  return {
    kind: "valid",
    resolved: {
      name,
      ...(description !== undefined ? { description } : {}),
      identity: {
        kind: "file",
        name,
        source,
        path: filePath,
        sha256: sha256Hex(bytes),
      },
      profile,
    },
  };
}

function readBoundedFile(
  filePath: string,
  followSymlinks: boolean,
): { bytes: Buffer; realPath: string } | "oversize" | null {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      followSymlinks ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch {
    return null;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return null;
    if (info.size > PROFILE_MAX_BYTES) return "oversize";
    const bytes = readFileSync(fd);
    if (bytes.length > PROFILE_MAX_BYTES) return "oversize";
    const realPath = followSymlinks ? realpathSync(filePath) : filePath;
    return { bytes, realPath };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function resolveProjectPromptsDir(cwd: string): string | null {
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return null;
  }
  const configDir = path.join(realCwd, CONFIG_DIR_NAME);
  let realConfigDir: string;
  try {
    realConfigDir = realpathSync(configDir);
  } catch {
    return null;
  }
  if (realConfigDir !== configDir || !isWithinTrustedBase(realCwd, realConfigDir)) return null;
  const promptsDir = path.join(realConfigDir, "prompts");
  let realPromptsDir: string;
  try {
    realPromptsDir = realpathSync(promptsDir);
  } catch {
    return null;
  }
  if (realPromptsDir !== promptsDir || !isWithinTrustedBase(realCwd, realPromptsDir)) return null;
  return realPromptsDir;
}

function resolveGlobalPromptsDir(): string | null {
  const agentDir = path.resolve(getAgentDir());
  const promptsDir = path.join(agentDir, "prompts");
  try {
    return realpathSync(promptsDir);
  } catch {
    return null;
  }
}

function scanDirectory(
  promptsDir: string,
  source: FileProfileSource,
  cwd: string,
  followSymlinks: boolean,
): Map<string, ScannedEntry> {
  const results = new Map<string, ScannedEntry>();
  let entries: Dirent[];
  try {
    entries = readdirSync(promptsDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (!entry.name.endsWith(".md")) continue;
    const stem = entry.name.slice(0, -3);
    if (stem.length < 1 || stem.length > PROFILE_NAME_MAX_LENGTH) continue;
    const candidatePath = path.join(promptsDir, entry.name);
    if (!entry.isFile() && !(followSymlinks && entry.isSymbolicLink())) continue;
    const read = readBoundedFile(candidatePath, followSymlinks);
    if (read === null) continue;
    if (read === "oversize") {
      // Cannot inspect frontmatter safely past the byte limit; do not treat as ordinary or crash discovery.
      continue;
    }
    const parsed = parseProfileFile(stem, source, read.realPath, read.bytes, cwd);
    if (parsed.kind !== "ordinary") results.set(stem, parsed);
  }
  return results;
}

/**
 * Resolves the effective profile namespace: host profiles first, then eligible project
 * file-backed profiles, then global file-backed profiles. An ordinary template never
 * shadows a lower-precedence profile; an invalid opted-in profile at the winning
 * precedence blocks that name and records a path-and-field diagnostic.
 */
export function resolveProfiles(options: ResolveProfilesOptions): ResolvedProfiles {
  const profiles: Record<string, Profile> = { ...options.hostProfiles };
  const fileProfiles = new Map<string, ResolvedFileProfile>();
  const diagnostics = new Map<string, ProfileDiagnostic>();
  if (!options.discoverPromptProfiles) return { profiles, fileProfiles, diagnostics };

  const projectEntries =
    options.includeProject && options.projectTrusted
      ? (() => {
          const dir = resolveProjectPromptsDir(options.cwd);
          return dir
            ? scanDirectory(dir, "project", options.cwd, false)
            : new Map<string, ScannedEntry>();
        })()
      : new Map<string, ScannedEntry>();
  const globalDir = resolveGlobalPromptsDir();
  const globalEntries = globalDir
    ? scanDirectory(globalDir, "user", options.cwd, true)
    : new Map<string, ScannedEntry>();

  const names = new Set<string>([...projectEntries.keys(), ...globalEntries.keys()]);
  for (const name of [...names].sort()) {
    // Host-configured profiles always win and ignore same-named prompt files.
    if (Object.hasOwn(options.hostProfiles, name)) continue;
    const winner = projectEntries.get(name) ?? globalEntries.get(name);
    if (!winner || winner.kind === "ordinary") continue;
    if (winner.kind === "invalid") {
      diagnostics.set(name, winner.diagnostic);
      continue;
    }
    fileProfiles.set(name, winner.resolved);
    profiles[name] = winner.resolved.profile;
  }
  return { profiles, fileProfiles, diagnostics };
}

/**
 * Revalidates a pinned file-backed profile identity against the current authorized profile
 * resolution. Never substitutes another source, path, or content revision under the same name.
 */
export function assertFileProfileIdentity(
  expected: ProfileIdentity,
  stepProfile: string,
  resolved: ResolvedProfiles,
  hostProfiles: Record<string, Profile>,
  projectTrusted: boolean,
  scope: FileProfileSource,
): ResolvedFileProfile {
  if (expected.source === "project" && (scope !== "project" || !projectTrusted)) {
    throw new RunFailure(
      "unauthorized",
      `File-backed profile "${stepProfile}" is no longer authorized`,
      { profile: stepProfile, source: expected.source, path: expected.path },
    );
  }
  if (Object.hasOwn(hostProfiles, stepProfile)) {
    throw new RunFailure(
      "unauthorized",
      `File-backed profile "${stepProfile}" was shadowed by a host profile`,
      { profile: stepProfile, source: expected.source, path: expected.path },
    );
  }
  const diagnostic = resolved.diagnostics.get(stepProfile);
  if (diagnostic) {
    throw profileDiagnosticFailure(diagnostic, "unauthorized");
  }
  const current = resolved.fileProfiles.get(stepProfile);
  if (!current) {
    throw new RunFailure(
      "unauthorized",
      `File-backed profile "${stepProfile}" is no longer available`,
      { profile: stepProfile, source: expected.source, path: expected.path },
    );
  }
  if (current.identity.source !== expected.source) {
    throw new RunFailure(
      "unauthorized",
      `File-backed profile "${stepProfile}" source changed since launch (${expected.source} -> ${current.identity.source})`,
      {
        profile: stepProfile,
        expectedSource: expected.source,
        actualSource: current.identity.source,
        path: expected.path,
      },
    );
  }
  if (current.identity.path !== expected.path) {
    throw new RunFailure(
      "unauthorized",
      `File-backed profile "${stepProfile}" path changed since launch`,
      {
        profile: stepProfile,
        expectedPath: expected.path,
        actualPath: current.identity.path,
      },
    );
  }
  if (current.identity.sha256 !== expected.sha256) {
    throw new RunFailure(
      "unauthorized",
      `File-backed profile "${stepProfile}" contents changed since launch`,
      {
        profile: stepProfile,
        source: expected.source,
        path: expected.path,
        expectedSha256: expected.sha256,
        actualSha256: current.identity.sha256,
      },
    );
  }
  return current;
}
