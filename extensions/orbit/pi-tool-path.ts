import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

// What pi's file tools do to a model-supplied path before opening it
// (normalizePath in pi's dist/utils/paths.js, resolveToCwd and resolveReadPathAsync
// in dist/core/tools/path-utils.js). Anything that decides by path has to judge
// the file pi will open, not only the string as typed. pi doesn't export these,
// so they are repeated here step for step; tests/exec-guard-pi-paths.test.ts
// compares the two, so a pi bump that changes the rules fails there.
// That only covers the pi in our lockfile, and an npm install doesn't use it, so
// package.json also keeps pi below 1.11, where these rules change.
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

// `/c/x`, `/mnt/c/x` and `/cygdrive/c/x` as the drive path pi opens on Windows.
function fromShellDrivePath(p: string): string {
  if (p.startsWith("//") || p.includes("\\")) return p;
  const m = p.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  return m ? `${m[1].toUpperCase()}:\\${(m[2] ?? "").replaceAll("/", "\\")}` : p;
}

/** The absolute path pi's file tools open for `raw`. Throws, as pi does, on a
 *  file URL that names no local path. */
export function piToolPath(raw: string, cwd: string, home: string): string {
  const win32 = process.platform === "win32";
  let p = raw.replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (win32) p = fromShellDrivePath(p);
  if (p === "~") p = home;
  else if (p.startsWith("~/") || (win32 && p.startsWith("~\\"))) p = path.join(home, p.slice(2));
  else if (p.startsWith("file://")) p = fileURLToPath(p);
  return path.isAbsolute(p) ? p : path.resolve(cwd, p);
}

/** `piToolPath` for the read tool, which also tries the spellings macOS gives
 *  its own files when the path as typed doesn't exist. */
export function piReadPath(raw: string, cwd: string, home: string): string {
  const opened = piToolPath(raw, cwd, home);
  const typed = path.resolve(opened);
  if (fs.existsSync(typed)) return opened;
  const nfd = typed.normalize("NFD");
  const variants = [
    typed.replace(/ (AM|PM)\./gi, "\u202F$1."),
    nfd,
    typed.replace(/'/g, "\u2019"),
    nfd.replace(/'/g, "\u2019"),
  ];
  return variants.find((v) => v !== typed && fs.existsSync(v)) ?? opened;
}

/** The absolute path `toolName` opens for `raw`, or null when pi can't open it. */
export function piOpenedPath(
  toolName: string,
  raw: string,
  cwd: string,
  home: string,
): string | null {
  try {
    return (toolName.toLowerCase() === "read" ? piReadPath : piToolPath)(raw, cwd, home);
  } catch {
    return null;
  }
}
