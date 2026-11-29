import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { collectCandidateRoots, loadPackage } from "../server/channels/runtime-loader.ts";

const repoRoot = resolve(import.meta.dirname, "..");

test("collectCandidateRoots prefers PASEO_IM_ROOT and PASEO_HOME/config.json over unrelated cwd/argv1", () => {
  const home = mkdtempSync(join(tmpdir(), "paseo-im-loader-home-"));
  const hostPluginDir = mkdtempSync(join(tmpdir(), "paseo-im-loader-host-"));
  const customDir = mkdtempSync(join(tmpdir(), "paseo-im-loader-custom-"));
  try {
    mkdirSync(join(customDir), { recursive: true });
    writeFileSync(join(customDir, "paseo-plugin.json"), JSON.stringify({ id: "paseo-im" }), "utf8");
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        plugins: {
          "other-id": { source: "directory", path: customDir, enabled: true },
          "paseo-im": { source: "directory", path: repoRoot, enabled: true },
        },
      }),
      "utf8",
    );

    const roots = collectCandidateRoots({
      env: { PASEO_HOME: home },
      cwd: hostPluginDir,
      argv1: join(hostPluginDir, "plugin-process.js"),
    });
    assert.equal(roots[0], repoRoot);
    assert.ok(roots.includes(customDir));
    assert.ok(roots.indexOf(repoRoot) < roots.indexOf(hostPluginDir));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(hostPluginDir, { recursive: true, force: true });
    rmSync(customDir, { recursive: true, force: true });
  }
});

test("loadPackage resolves @larksuiteoapi/node-sdk when cwd and process.argv[1] point outside the plugin", async () => {
  const home = mkdtempSync(join(tmpdir(), "paseo-im-sdk-home-"));
  const foreignDir = mkdtempSync(join(tmpdir(), "paseo-im-foreign-"));
  try {
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        plugins: {
          "paseo-im": { source: "directory", path: repoRoot, enabled: true },
        },
      }),
      "utf8",
    );

    const sdk = await loadPackage<{
      Client?: unknown;
      WSClient?: unknown;
      EventDispatcher?: unknown;
      Domain?: unknown;
    }>("@larksuiteoapi/node-sdk", {
      env: { PASEO_HOME: home },
      cwd: foreignDir,
      argv1: join(foreignDir, "plugin-process.js"),
    });
    assert.equal(typeof sdk.Client, "function");
    assert.equal(typeof sdk.WSClient, "function");
    assert.equal(typeof sdk.EventDispatcher, "function");
    assert.ok(sdk.Domain);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(foreignDir, { recursive: true, force: true });
  }
});
