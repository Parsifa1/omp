import { createHash } from "crypto";
import {
  appendFileSync,
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";

const DEBUG = process.env.COMMENT_CHECKER_DEBUG === "1";
const debugFile = join(tmpdir(), "comment-checker-debug.log");

function debugLog(...args: unknown[]) {
  if (DEBUG) {
    const msg = `[${new Date().toISOString()}] [comment-checker:downloader] ${
      args.map(a => typeof a === "object" ? JSON.stringify(a, null, 2) : String(a)).join(" ")
    }\n`;
    appendFileSync(debugFile, msg);
  }
}

const REPO = "code-yeongyu/go-claude-code-comment-checker";

/** Binary release pinned by this extension. Bump together with the release it tracks. */
export const COMMENT_CHECKER_VERSION = "0.8.0";

const DOWNLOAD_TIMEOUT_MS = 30_000;
const CHECKSUM_TIMEOUT_MS = 30_000;

interface PlatformInfo {
  os: string;
  arch: string;
  ext: "tar.gz" | "zip";
}

const PLATFORM_MAP: Record<string, PlatformInfo> = {
  "darwin-arm64": { os: "darwin", arch: "arm64", ext: "tar.gz" },
  "darwin-x64": { os: "darwin", arch: "amd64", ext: "tar.gz" },
  "linux-arm64": { os: "linux", arch: "arm64", ext: "tar.gz" },
  "linux-x64": { os: "linux", arch: "amd64", ext: "tar.gz" },
  "win32-x64": { os: "windows", arch: "amd64", ext: "zip" },
};

/**
 * Get the cache directory for oh-my-pi binaries.
 */
export function getCacheDir(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || process.env.APPDATA;
    const base = localAppData || join(homedir(), "AppData", "Local");
    return join(base, "omp", "bin");
  }

  const xdgCache = process.env.XDG_CACHE_HOME;
  const base = xdgCache || join(homedir(), ".cache");
  return join(base, "omp", "bin");
}

/**
 * Versioned cache directory so stale binaries are never reused across upgrades.
 */
function getVersionDir(): string {
  return join(getCacheDir(), `comment-checker-v${COMMENT_CHECKER_VERSION}`);
}

/**
 * Get the binary name based on platform.
 */
export function getBinaryName(): string {
  return process.platform === "win32" ? "comment-checker.exe" : "comment-checker";
}

/**
 * Get the cached binary path if it exists.
 */
export function getCachedBinaryPath(): string | null {
  const binaryPath = join(getVersionDir(), getBinaryName());
  return existsSync(binaryPath) ? binaryPath : null;
}

/**
 * Ensure cache directory exists.
 */
function ensureCacheDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

/**
 * Download file from URL to destination.
 */
async function downloadFile(url: string, dest: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Failed to download: ${response.status} ${response.statusText}`);
  }
  if (!response.body) {
    throw new Error("Response body is null");
  }

  await Bun.write(dest, response);
}

/**
 * Fetch the expected sha256 for an asset from the release's checksums.txt.
 */
async function fetchExpectedChecksum(assetName: string, version: string): Promise<string> {
  const url = `https://github.com/${REPO}/releases/download/v${version}/checksums.txt`;
  const response = await fetch(url, { signal: AbortSignal.timeout(CHECKSUM_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Failed to download checksums: ${response.status} ${response.statusText}`);
  }
  const text = await response.text();
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes(assetName)) continue;
    const match = /([0-9a-fA-F]{64})/.exec(line);
    if (match) return match[1].toLowerCase();
  }
  throw new Error(`No checksum listed for ${assetName}`);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

/**
 * Extract a .tar.gz or .zip archive using the system tar binary.
 * Windows ships bsdtar which handles both formats; Unix tar handles tar.gz.
 */
async function extractArchive(archivePath: string, destDir: string): Promise<void> {
  const proc = Bun.spawn(["tar", "-xf", archivePath, "-C", destDir], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (exitCode !== 0) {
    const detail = stderr.trim();
    throw new Error(
      `tar extraction failed with exit code ${exitCode}${detail ? `: ${detail}` : ""}`,
    );
  }
}

/**
 * Set executable permission on Unix.
 */
function ensureExecutable(filePath: string): void {
  if (process.platform !== "win32") {
    try {
      chmodSync(filePath, 0o755);
    } catch (err) {
      throw new Error(`Failed to chmod ${filePath}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

/**
 * Download the comment-checker binary from GitHub Releases.
 * Verifies the release checksum, extracts into a private staging directory,
 * and atomically installs the binary into the versioned cache path.
 * Returns the path to the downloaded binary, or null on failure.
 */
export async function downloadCommentChecker(): Promise<string | null> {
  const platformKey = `${process.platform}-${process.arch}`;
  const platformInfo = PLATFORM_MAP[platformKey];

  if (!platformInfo) {
    debugLog(`Unsupported platform: ${platformKey}`);
    return null;
  }

  const cachedPath = getCachedBinaryPath();
  if (cachedPath) {
    debugLog("Binary already cached at:", cachedPath);
    return cachedPath;
  }

  const version = COMMENT_CHECKER_VERSION;
  const { os, arch, ext } = platformInfo;
  const assetName = `comment-checker_v${version}_${os}_${arch}.${ext}`;
  const downloadUrl = `https://github.com/${REPO}/releases/download/v${version}/${assetName}`;

  debugLog(`Downloading from: ${downloadUrl}`);

  let stagingDir: string | null = null;
  try {
    ensureCacheDir(getCacheDir());
    stagingDir = mkdtempSync(join(getCacheDir(), "comment-checker-tmp-"));

    const archivePath = join(stagingDir, assetName);
    await downloadFile(downloadUrl, archivePath);
    debugLog(`Downloaded archive to: ${archivePath}`);

    const expectedSha = await fetchExpectedChecksum(assetName, version);
    const actualSha = await sha256File(archivePath);
    if (actualSha !== expectedSha) {
      throw new Error(
        `Checksum mismatch for ${assetName}: expected ${expectedSha}, got ${actualSha}`,
      );
    }
    debugLog("Checksum verified:", expectedSha);

    const extractDir = join(stagingDir, "extract");
    mkdirSync(extractDir);
    debugLog("Extracting archive:", archivePath, "to", extractDir);
    await extractArchive(archivePath, extractDir);

    const binaryName = getBinaryName();
    const extractedBinary = join(extractDir, binaryName);
    if (!existsSync(extractedBinary)) {
      throw new Error(`Archive did not contain expected binary: ${binaryName}`);
    }
    ensureExecutable(extractedBinary);

    const versionDir = getVersionDir();
    mkdirSync(versionDir, { recursive: true });
    const binaryPath = join(versionDir, binaryName);
    try {
      renameSync(extractedBinary, binaryPath);
    } catch (err) {
      // A concurrent session may have installed the same verified binary first.
      if (!existsSync(binaryPath)) throw err;
    }

    debugLog(`Successfully installed comment-checker binary at: ${binaryPath}`);
    return binaryPath;
  } catch (err) {
    debugLog("Failed to download:", err);
    return null;
  } finally {
    if (stagingDir !== null) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch (err) {
        debugLog("Failed to cleanup staging dir:", err);
      }
    }
  }
}

/**
 * Ensure the comment-checker binary is available.
 * First checks cache, then downloads if needed.
 * Returns the binary path or null if unavailable.
 */
export async function ensureCommentCheckerBinary(): Promise<string | null> {
  const cachedPath = getCachedBinaryPath();
  if (cachedPath) {
    debugLog("Using cached binary:", cachedPath);
    return cachedPath;
  }

  return downloadCommentChecker();
}
