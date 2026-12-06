// "Check for updates" for the desktop app. The repo and its releases are
// private, so the app cannot ask GitHub; it asks this server, which reports
// the newest installer the owner has put in the downloads folder (or the
// version and link set in the environment, for installers hosted elsewhere).

export type DesktopPlatform = "win32" | "linux" | "linux-deb";
export type Installer = { platform: DesktopPlatform; version: string; name: string };

// Installer names as electron-builder writes them:
//   Venpoint.Setup.0.1.12.exe / Venpoint Setup 0.1.12.exe
//   Venpoint-0.1.12.AppImage
//   venpoint-desktop_0.1.12_amd64.deb
const PATTERNS: Array<{ platform: DesktopPlatform; pattern: RegExp }> = [
  { platform: "win32", pattern: /^Venpoint[ .]Setup[ .](\d+\.\d+\.\d+)\.exe$/i },
  { platform: "linux", pattern: /^Venpoint-(\d+\.\d+\.\d+)\.AppImage$/i },
  { platform: "linux-deb", pattern: /^venpoint-desktop_(\d+\.\d+\.\d+)_amd64\.deb$/i },
];

export function parseInstallerName(name: string): Installer | null {
  for (const { platform, pattern } of PATTERNS) {
    const match = pattern.exec(name);

    if (match) {
      return { platform, version: match[1], name };
    }
  }

  return null;
}

// > 0 when a is newer than b. Non-numeric or missing parts count as 0.
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0);

  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);

    if (difference !== 0) {
      return difference;
    }
  }

  return 0;
}

// The newest installer per platform among the given file names.
export function newestInstallers(names: string[]): Partial<Record<DesktopPlatform, Installer>> {
  const newest: Partial<Record<DesktopPlatform, Installer>> = {};

  for (const name of names) {
    const installer = parseInstallerName(name);

    if (installer && (!newest[installer.platform] || compareVersions(installer.version, newest[installer.platform]!.version) > 0)) {
      newest[installer.platform] = installer;
    }
  }

  return newest;
}
