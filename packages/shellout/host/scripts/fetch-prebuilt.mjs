/**
 * Optional prebuilt native downloader for `dsh-shellout`.
 *
 * Downloads the platform-matched `dsh_shellout.<platform>-<arch>.node` addon
 * and `dsh-runner-sup.<platform>-<arch>` binary from a GitHub Release tagged
 * `shellout-v<version>`, verifies SHA-256 digests against `SHA256SUMS.txt` and
 * checks `dlopen()` + `nativeContractSignature()` before committing atomically.
 *
 * Always exits 0 on unsupported platforms (e.g. Windows, Linux musl), offline
 * hosts, or missing releases so installation never fails.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SUPPORTED_TARGETS = new Set(["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"]);

/** @param {string} [platform] @returns {boolean} */
export function detectLinuxMusl(platform = process.platform) {
  if (platform !== "linux") return false;
  try {
    const report = process.report?.getReport?.();
    const header = typeof report === "object" && report !== null ? report.header : undefined;
    if (header && typeof header === "object" && !header.glibcVersionRuntime) {
      return true;
    }
  } catch {
    // Assume glibc if process.report is unavailable.
  }
  return false;
}

/**
 * Return `{ addonAsset, supAsset }` for a supported Unix target, or `undefined`.
 * @param {string} [platform]
 * @param {string} [arch]
 * @param {boolean} [isMusl]
 */
export function shelloutPrebuiltAssets(
  platform = process.platform,
  arch = process.arch,
  isMusl = detectLinuxMusl(platform),
) {
  if (platform === "linux" && isMusl) return undefined;
  const key = `${platform}-${arch}`;
  if (!SUPPORTED_TARGETS.has(key)) return undefined;
  return {
    addonAsset: `dsh_shellout.${key}.node`,
    supAsset: `dsh-runner-sup.${key}`,
  };
}

/** @param {string} sumsText @param {string} filename */
export function parseSha256Sums(sumsText, filename) {
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const [, hex, entryName] = match;
    if (entryName.trim() === filename) return hex.toLowerCase();
  }
  return undefined;
}

/** @param {Buffer} buffer @param {string} expectedHex */
export function verifySha256(buffer, expectedHex) {
  return createHash("sha256").update(buffer).digest("hex") === expectedHex.toLowerCase();
}

function logInfo(message, env) {
  if (env.DSH_SHELLOUT_QUIET === "1") return;
  console.log(`[dsh-shellout] ${message}`);
}

/** Download and verify prebuilt `dsh-shellout` addon + supervisor binary. */
export async function fetchShelloutPrebuilt(options = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const hostPkgRoot = options.hostPkgRoot ?? resolve(here, "..");
  const nativeDir = options.nativeDir ?? resolve(hostPkgRoot, "..", "native");
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  if (env.DSH_SHELLOUT_SKIP_DOWNLOAD === "1" || env.DSH_SHELLOUT_DISABLE_NATIVE === "1") {
    return { status: "skipped", reason: "disabled-by-env" };
  }

  const assets = shelloutPrebuiltAssets(options.platform, options.arch, options.isMusl);
  if (assets === undefined) {
    return {
      status: "skipped",
      reason: `unsupported-target:${options.platform ?? process.platform}-${options.arch ?? process.arch}`,
    };
  }

  const localAddon = join(nativeDir, "dsh_shellout_native.node");
  const dstAddon = join(nativeDir, assets.addonAsset);
  const dstSup = join(nativeDir, assets.supAsset);
  const localSup = join(nativeDir, "dsh-runner-sup");
  if (
    (existsSync(dstAddon) || existsSync(localAddon)) &&
    (existsSync(dstSup) || existsSync(localSup))
  ) {
    return { status: "present", addonPath: existsSync(dstAddon) ? dstAddon : localAddon };
  }

  if (typeof fetchImpl !== "function") {
    return { status: "skipped", reason: "no-fetch" };
  }

  let version = "0.2.0";
  try {
    const pkg = JSON.parse(readFileSync(join(hostPkgRoot, "package.json"), "utf8"));
    if (typeof pkg.version === "string" && pkg.version.trim().length > 0) {
      version = pkg.version.trim();
    }
  } catch {
    // Keep default version.
  }

  const tag = env.DSH_SHELLOUT_RELEASE_TAG?.trim() || `shellout-v${version}`;
  const repo = env.DSH_SHELLOUT_RELEASE_REPO?.trim() || "NolanHo/dsh-kagari";
  const baseUrl = (
    env.DSH_SHELLOUT_RELEASE_BASE_URL?.trim() ||
    `https://github.com/${repo}/releases/download/${tag}`
  ).replace(/\/+$/, "");
  const timeoutMs = Number(env.DSH_SHELLOUT_DOWNLOAD_TIMEOUT_MS ?? 30_000) || 30_000;

  try {
    const sumsRes = await fetchImpl(`${baseUrl}/SHA256SUMS.txt`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
    if (!sumsRes.ok) {
      logInfo(
        `no prebuilt release checksums at ${tag} (HTTP ${sumsRes.status}); socket mode stays available`,
        env,
      );
      return { status: "unavailable", reason: `sums-http-${sumsRes.status}` };
    }
    const sumsText = await sumsRes.text();
    const expectedAddonHash = parseSha256Sums(sumsText, assets.addonAsset);
    const expectedSupHash = parseSha256Sums(sumsText, assets.supAsset);
    if (expectedAddonHash === undefined || expectedSupHash === undefined) {
      logInfo(`missing prebuilt checksum entries for ${assets.addonAsset} in ${tag}`, env);
      return { status: "unavailable", reason: "asset-not-in-sums" };
    }

    const [addonRes, supRes] = await Promise.all([
      fetchImpl(`${baseUrl}/${assets.addonAsset}`, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "follow",
      }),
      fetchImpl(`${baseUrl}/${assets.supAsset}`, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "follow",
      }),
    ]);
    if (!addonRes.ok || !supRes.ok) {
      logInfo(`failed to download shellout assets from ${tag}; socket mode stays available`, env);
      return { status: "unavailable", reason: `asset-http-${addonRes.status}-${supRes.status}` };
    }

    const addonBytes = Buffer.from(await addonRes.arrayBuffer());
    const supBytes = Buffer.from(await supRes.arrayBuffer());
    if (!verifySha256(addonBytes, expectedAddonHash) || !verifySha256(supBytes, expectedSupHash)) {
      logInfo(`SHA-256 mismatch for shellout prebuilt assets; discarding download`, env);
      return { status: "checksum-mismatch", reason: "sha256-mismatch" };
    }

    mkdirSync(nativeDir, { recursive: true });
    // Keep the `.node` suffix so `require()` dispatches to `dlopen()` during load verification.
    const tmpAddon = join(nativeDir, `.${process.pid}.${assets.addonAsset}`);
    const tmpSup = join(nativeDir, `.${process.pid}.${assets.supAsset}`);
    try {
      writeFileSync(tmpAddon, addonBytes, { mode: 0o755 });
      writeFileSync(tmpSup, supBytes, { mode: 0o755 });
      chmodSync(tmpSup, 0o755);

      if (
        options.verifyLoad !== false &&
        options.platform === undefined &&
        options.arch === undefined
      ) {
        const req = createRequire(import.meta.url);
        const loaded = req(tmpAddon);
        if (typeof loaded?.nativeContractSignature !== "function") {
          throw new Error("missing nativeContractSignature export");
        }
      }

      renameSync(tmpAddon, dstAddon);
      renameSync(tmpSup, dstSup);
    } catch (err) {
      for (const p of [tmpAddon, tmpSup]) {
        try {
          if (existsSync(p)) unlinkSync(p);
        } catch {
          // Ignore cleanup failure.
        }
      }
      logInfo(`shellout prebuilt verification failed (${String(err?.message ?? err)})`, env);
      return { status: "load-failed", reason: String(err?.message ?? err) };
    }

    logInfo(`installed prebuilt shellout native binaries (${tag}, SHA-256 verified)`, env);
    return { status: "installed", addonPath: dstAddon, supPath: dstSup };
  } catch (err) {
    logInfo(`prebuilt download skipped (${String(err?.message ?? err)})`, env);
    return { status: "error", reason: String(err?.message ?? err) };
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  await fetchShelloutPrebuilt();
}
