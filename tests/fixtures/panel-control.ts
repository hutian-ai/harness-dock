import { constants } from "node:fs";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/** Build the real socket boundary into the fixture, without depending on mutable workspace dist files. */
export async function writePanelControlFixture(bundle: string): Promise<void> {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const protocolPackage = join(root, "packages/protocol/package.json");
  const protocol = join(bundle, "node_modules/@harness-dock/protocol");
  await mkdir(join(bundle, "dist"), { recursive: true });
  await mkdir(join(protocol, "dist"), { recursive: true });
  const compile = async (source: string, target: string) => {
    const { outputText, diagnostics } = ts.transpileModule(
      await readFile(source, "utf8"),
      {
        fileName: source,
        reportDiagnostics: true,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          verbatimModuleSyntax: true,
          rewriteRelativeImportExtensions: true,
        },
      },
    );
    if (
      diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error)
    )
      throw new Error("invalid_panel_control_fixture");
    await writeFile(target, outputText);
  };
  await compile(
    join(root, "apps/daemon/src/device-resources.ts"),
    join(bundle, "dist/device-resources.js"),
  );
  await compile(
    join(root, "apps/daemon/src/local-control.ts"),
    join(bundle, "dist/local-control.js"),
  );
  await copyFile(protocolPackage, join(protocol, "package.json"));
  for (const name of await readdir(join(root, "packages/protocol/src"))) {
    if (name.endsWith(".ts"))
      await compile(
        join(root, "packages/protocol/src", name),
        join(protocol, "dist", name.slice(0, -3) + ".js"),
      );
  }
  if (process.platform === "win32") {
    // Windows control endpoints apply the real pipe ACL. Keep its dependency
    // closure inside the fixture so the installed daemon survives payload removal.
    const drivers = join(bundle, "node_modules/@harness-dock/drivers");
    await mkdir(drivers, { recursive: true });
    await writeFile(
      join(drivers, "package.json"),
      JSON.stringify({
        name: "@harness-dock/drivers",
        type: "module",
        exports: "./windows-security.js",
      }),
    );
    await compile(
      join(root, "packages/drivers/src/windows-security.ts"),
      join(drivers, "windows-security.js"),
    );
    async function copyDependency(
      name: string,
      importer: string,
      modules: string,
    ): Promise<void> {
      let directory: string | undefined;
      let manifest:
        { name: string; dependencies?: Record<string, string> } | undefined;
      // Metadata lookup must also work for dependencies with import-only exports.
      for (const search of createRequire(importer).resolve.paths(name) ?? []) {
        const found = await readFile(join(search, name, "package.json"), "utf8")
          .then(JSON.parse)
          .catch(() => undefined);
        if (found?.name === name) {
          manifest = found;
          directory = await realpath(join(search, name));
          break;
        }
      }
      if (!manifest || !directory)
        throw new Error(`fixture_dependency_missing:${name}`);
      const target = join(modules, name);
      await cp(directory, target, {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
        filter: (source) => basename(source) !== "node_modules",
      });
      for (const dependency of Object.keys(manifest.dependencies ?? {}))
        await copyDependency(
          dependency,
          join(directory, "package.json"),
          join(target, "node_modules"),
        );
    }
    await copyDependency(
      "execa",
      join(root, "package.json"),
      join(drivers, "node_modules"),
    );
  }
  const zod = await realpath(
    dirname(createRequire(protocolPackage).resolve("zod/package.json")),
  );
  // This fixture loads ESM only. Keep the complete JS tree, package metadata and license,
  // without repeatedly hashing TypeScript sources/declarations in every release preflight.
  await cp(zod, join(bundle, "node_modules/zod"), {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter: async (source) =>
      /\.(?:js|json)$/u.test(source) ||
      basename(source) === "LICENSE" ||
      (await lstat(source)).isDirectory(),
  });
}
