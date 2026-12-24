import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";

if (process.platform === "darwin")
  execFileSync(
    "/usr/bin/xcrun",
    ["swiftc", "-O", "native/device-key.swift", "-o", "dist/device-key"],
    { stdio: "inherit" },
  );
if (process.platform === "win32")
  copyFileSync("native/device-key.ps1", "dist/device-key.ps1");
