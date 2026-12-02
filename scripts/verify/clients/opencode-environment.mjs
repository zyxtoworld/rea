import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  clientProjectConfigurationPaths,
  openCodeManagedPreferencePaths,
  openCodeSystemConfigPaths,
} from "../../../dist/application/SupportedClientLocations.js";
import { currentUser } from "../../../dist/application/OpenCodeManagedPreferences.js";

const INHERITED_ENVIRONMENT_NAMES = ["PATH", "TMPDIR", "LANG", "LC_ALL"];
const WINDOWS_ENVIRONMENT_NAMES = [
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
];

/** @returns {NodeJS.ProcessEnv} Redirect client state and pass only required host variables to subprocesses. */
export function openCodeVerificationEnvironment({
  inherited,
  account,
  profile,
  lab,
  dialect,
  runId,
}) {
  const inheritedByName = new Map(
    Object.entries(inherited).map(([name, value]) => [
      name.toLowerCase(),
      value,
    ]),
  );
  const inheritedNames = [
    ...INHERITED_ENVIRONMENT_NAMES,
    ...(process.platform === "win32" ? WINDOWS_ENVIRONMENT_NAMES : []),
  ];
  return {
    ...Object.fromEntries(
      inheritedNames.flatMap((name) => {
        const value = inheritedByName.get(name.toLowerCase());
        return value === undefined ? [] : [[name, value]];
      }),
    ),
    HOME: account,
    USERPROFILE: account,
    XDG_CONFIG_HOME: join(lab, "config"),
    XDG_CACHE_HOME: join(lab, "cache"),
    XDG_DATA_HOME: join(lab, "data"),
    XDG_STATE_HOME: join(lab, "state"),
    APPDATA: join(lab, "appdata", "roaming"),
    LOCALAPPDATA: join(lab, "appdata", "local"),
    TMPDIR: lab,
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    ...(process.platform === "win32"
      ? {
          TEMP: lab,
          TMP: lab,
          PROGRAMDATA: join(lab, "programdata"),
        }
      : {}),
    ...(dialect === "v1" ? { OPENCODE_PURE: "true" } : {}),
    REA_PROCESS_RUN_ID: runId,
    OPENCODE_CONFIG_DIR: profile,
    REA_MCP_TOOL_CATALOG_PROFILE: "full",
  };
}

/** Refuse foreign configuration and config-free executable plugin sources. */
export async function assertIsolatedOpenCodeSources(
  workspaceDirectory,
  dialect,
  context,
) {
  if (dialect !== "v2") return;
  const projectConfigs = clientProjectConfigurationPaths(
    { name: "opencode", format: "opencode" },
    workspaceDirectory,
    context.platform,
  );
  assert(
    projectConfigs.ok,
    "OpenCode V2 project configuration paths must resolve for the lab workspace",
  );
  const systemConfigs = openCodeSystemConfigPaths(context);
  const pluginRoots = new Set([
    ...projectConfigs.value
      .map(dirname)
      .filter((path) => basename(path) === ".opencode"),
    ...systemConfigs.map(dirname),
  ]);
  const sources = new Set([
    ...projectConfigs.value,
    ...systemConfigs,
    ...openCodeManagedPreferencePaths(context, currentUser()),
    // OpenCode discovers these directories without an entry in a config file.
    ...[...pluginRoots].flatMap((root) => [
      join(root, "plugin"),
      join(root, "plugins"),
    ]),
  ]);
  for (const path of sources) {
    await access(path).then(
      () => {
        assert.fail(
          `OpenCode V2 has an uncontrolled configuration or plugin source at ${path}; use an isolated verification environment before claiming lab isolation`,
        );
      },
      (cause) => {
        if (cause?.code !== "ENOENT") throw cause;
      },
    );
  }
}
