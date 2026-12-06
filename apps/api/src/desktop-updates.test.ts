import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, newestInstallers, parseInstallerName } from "./desktop-updates.ts";

test("recognises electron-builder installer names, and nothing else", () => {
  assert.deepEqual(parseInstallerName("Venpoint.Setup.0.1.12.exe"), { platform: "win32", version: "0.1.12", name: "Venpoint.Setup.0.1.12.exe" });
  assert.equal(parseInstallerName("Venpoint Setup 0.1.12.exe")?.platform, "win32");
  assert.equal(parseInstallerName("Venpoint-0.1.12.AppImage")?.platform, "linux");
  assert.equal(parseInstallerName("venpoint-desktop_0.1.12_amd64.deb")?.platform, "linux-deb");
  assert.equal(parseInstallerName("../../etc/passwd"), null);
  assert.equal(parseInstallerName("Venpoint.Setup.0.1.12.exe.part"), null);
  assert.equal(parseInstallerName("notes.txt"), null);
});

test("version comparison is numeric, not alphabetical", () => {
  assert.ok(compareVersions("0.1.12", "0.1.9") > 0);
  assert.ok(compareVersions("0.2.0", "0.1.99") > 0);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.ok(compareVersions("0.1.8", "0.1.11") < 0);
});

test("picks the newest installer per platform", () => {
  const newest = newestInstallers(["Venpoint.Setup.0.1.9.exe", "Venpoint.Setup.0.1.12.exe", "Venpoint-0.1.11.AppImage", "readme.md", "venpoint-desktop_0.1.10_amd64.deb"]);
  assert.equal(newest.win32?.name, "Venpoint.Setup.0.1.12.exe");
  assert.equal(newest.linux?.version, "0.1.11");
  assert.equal(newest["linux-deb"]?.version, "0.1.10");
  assert.deepEqual(newestInstallers([]), {});
});
