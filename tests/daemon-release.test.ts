import assert from "node:assert/strict";
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { initializeDevice } from "../apps/daemon/src/config.ts";
import {
  manageInstallation,
  readInstallation,
} from "../apps/daemon/src/installation.ts";
import {
  verifyRelease,
  writeReleaseManifest,
} from "../apps/daemon/src/release-manifest.ts";
import { prepareDeployment } from "../scripts/prepare-deployment.ts";

async function workspace(t: TestContext) {
  await mkdir(".local", { recursive: true });
  const root = await realpath(await mkdtemp(resolve(".local/release-test-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

test("daemon packaging keeps runtime, licenses and ACPX patch inputs independent of the store", async (t) => {
  const root = await workspace(t);
  const source = join(root, "store");
  await writeFile(source, "shared");
  const deploy = join(root, "daemon");
  const keep = [
    "dist/cli.js",
    "node_modules/acpx/dist/runtime.d.ts",
    "node_modules/zod/LICENSE",
    "node_modules/mod/addon.node",
  ];
  const omit = [
    "dist/cli.js.map",
    "dist/cli.d.ts",
    "node_modules/acpx/node_modules/zod/src/index.ts",
    "node_modules/zod/index.d.cts",
  ];
  for (const name of [...keep, ...omit]) {
    const file = join(deploy, name);
    await mkdir(dirname(file), { recursive: true });
    await link(source, file);
  }
  await prepareDeployment(deploy, true);
  for (const name of omit)
    await assert.rejects(readFile(join(deploy, name)), { code: "ENOENT" });
  await writeFile(source, "updated");
  for (const name of keep)
    assert.equal(await readFile(join(deploy, name), "utf8"), "shared");
});

test(
  "only a successful switch prunes verified obsolete releases and preserves rollback and unrelated data",
  { timeout: 90000 },
  async (t) => {
    const root = await workspace(t);
    const home = join(root, "device");
    const { configPath: config } = await initializeDevice({
      home,
      cwd: root,
      endpoint: "ws://127.0.0.1:1/",
    });
    const install = join(home, "installation");
    const releases = join(install, "releases");
    async function bundle(version: string, broken = false) {
      const path = join(root, version);
      await mkdir(join(path, "dist"), { recursive: true });
      await writeFile(
        join(path, "package.json"),
        JSON.stringify({
          name: "@harness-dock/daemon",
          version,
          type: "module",
        }),
      );
      await writeFile(
        join(path, "dist/cli.js"),
        broken ? "process.exit(1)" : "",
      );
      await writeFile(join(path, "dist/device-main.js"), "");
      await writeReleaseManifest(path);
      return { path, id: (await verifyRelease(path)).id };
    }
    const a = await bundle("a"),
      b = await bundle("b"),
      c = await bundle("c"),
      bad = await bundle("bad", true);
    await manageInstallation("install", { config, bundle: a.path });
    await manageInstallation("upgrade", { config, bundle: b.path });
    const snapshot = await readInstallation(install, config);
    await assert.rejects(
      manageInstallation("upgrade", { config, bundle: bad.path }),
    );
    assert.deepEqual(await readInstallation(install, config), snapshot);
    assert.equal((await verifyRelease(join(releases, a.id))).id, a.id);
    const external = await bundle("external");
    await symlink(
      external.path,
      join(releases, external.id),
      process.platform === "win32" ? "junction" : "dir",
    );
    const altered = join(releases, bad.id, "keep.txt");
    await writeFile(altered, "not part of a release");
    await mkdir(join(releases, ".staging-other"));
    // An older, verified release can still own the selected Node binary.
    const shared = await bundle("shared");
    await rm(join(shared.path, "dock-release.json"));
    const runtimeName = process.platform === "win32" ? "node.exe" : "node";
    await copyFile(process.execPath, join(shared.path, runtimeName));
    await writeReleaseManifest(shared.path);
    const { id: sharedId } = await verifyRelease(shared.path);
    await rename(shared.path, join(releases, sharedId));
    const runtime = join(releases, sharedId, runtimeName);
    await manageInstallation("upgrade", { config, bundle: c.path, runtime });
    assert.deepEqual(
      (await readdir(releases)).sort(),
      [b.id, c.id, bad.id, external.id, sharedId, ".staging-other"].sort(),
    );
    assert.equal(await readFile(altered, "utf8"), "not part of a release");
    assert.equal((await verifyRelease(external.path)).id, external.id);
    await manageInstallation("rollback", { config });
    const restored = await readInstallation(install, config);
    assert.equal(restored?.current.id, b.id);
    assert.equal(restored?.previous?.id, c.id);
    assert.equal((await verifyRelease(join(releases, sharedId))).id, sharedId);
  },
);
