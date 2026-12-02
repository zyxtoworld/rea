import { stat } from "node:fs/promises";
import { basename } from "node:path";

import {
  AnalysisCleanupLease,
  ArtifactFileCleanupFailure,
} from "../resources/index.js";
import {
  DPKG_PROVIDES_FORMAT,
  PACKAGE_FILE_FIELDS,
  packageFileMismatch,
  parseDependencyProviders,
  parseDpkgDebFields,
  type PackageFileFields,
} from "../domain/desktop/debianPackageFile.js";
import { parseAptPolicyOrigins } from "../domain/desktop/linuxPackages.js";
import type { DesktopPackage } from "../domain/desktop/desktopCapture.js";
import { installablePackages } from "./LibraryPackageInventory.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import {
  sameRegularFileState,
  type RegularFileState,
} from "../filesystem/RegularFile.js";
import {
  StableFileHashFailure,
  observeStableFile,
  stableFileHashCause,
} from "../filesystem/StableFileHash.js";
import {
  hostReadFailure,
  hostFileKind,
  isRefusedRead,
} from "./HostFileRead.js";
import { queryUtf8Text, type QueryRunner } from "./HostQuery.js";
import { errorMessage } from "../kernel/errorMessage.js";

type PackageFileFacts = Pick<
  DesktopPackage,
  "package_file" | "package_file_reason"
>;

/** The installed providers of virtual dependencies, and which apt can install from Ubuntu 24.04. */
const dependencyProviders = async (
  fields: PackageFileFields,
  runQuery: QueryRunner,
  signal: AbortSignal | undefined,
): Promise<
  Pick<
    NonNullable<DesktopPackage["package_file"]>,
    | "dependency_providers"
    | "dependency_providers_available"
    | "dependency_providers_reason"
  >
> => {
  const unknown = (why: string, providers?: Record<string, string[]>) => ({
    ...(providers === undefined ? {} : { dependency_providers: providers }),
    dependency_providers_reason: `${why}, so a dependency the host had no package of is installed by its own name, which apt refuses when it is virtual`,
  });
  if (fields.depends.length === 0 && fields.pre_depends.length === 0)
    return {
      dependency_providers: {},
      dependency_providers_available: {},
    };
  const outcome = await queryUtf8Text(
    runQuery,
    "dpkg-query",
    ["-W", `-f=${DPKG_PROVIDES_FORMAT}`],
    signal,
  );
  if (outcome.kind === "missing") return unknown("dpkg-query is not installed");
  if (outcome.kind === "undecodable")
    return unknown(
      "dpkg-query returned invalid UTF-8 for the installed packages",
    );
  if (outcome.kind !== "read")
    return unknown("dpkg-query could not list the installed packages");
  const providers = parseDependencyProviders(outcome.text, fields);
  if (providers === undefined)
    return unknown("dpkg-query listed installed packages REA could not read");
  const providerNames = [...new Set(Object.values(providers).flat())];
  if (providerNames.length === 0)
    return {
      dependency_providers: providers,
      dependency_providers_available: {},
    };
  const originPolicy = await queryUtf8Text(
    runQuery,
    "apt-cache",
    ["policy"],
    signal,
  );
  if (originPolicy.kind !== "read")
    return unknown(
      "apt-cache could not establish whether the installed providers are available from Ubuntu 24.04",
      providers,
    );
  const installable = await installablePackages(
    providerNames,
    {
      origins: parseAptPolicyOrigins(originPolicy.text),
      declared: new Set(),
    },
    runQuery,
    signal,
  );
  if (installable === undefined)
    return unknown(
      "apt-cache could not establish whether the installed providers are available from Ubuntu 24.04",
      providers,
    );
  const availableProviders = new Set(installable.installable);
  const available = Object.fromEntries(
    Object.entries(providers).map(([dependency, candidates]) => [
      dependency,
      candidates.filter((candidate) => availableProviders.has(candidate)),
    ]),
  );
  return {
    dependency_providers: providers,
    dependency_providers_available: available,
  };
};

/**
 * The file's SHA-256, size and identity, streamed through one admitted
 * descriptor that must hold still while it is read, or why it could not be
 * read. A close that fails is thrown with the handle's cleanup owner, which
 * fails the capture, even when the capture was also cancelled.
 */
const hashPackageFile = async (
  path: string,
  signal: AbortSignal | undefined,
): Promise<
  | {
      readonly sha256: string;
      readonly bytes: number;
      readonly state: RegularFileState;
    }
  | string
> => {
  let lease: AnalysisCleanupLease | undefined;
  try {
    return await observeStableFile(path, {
      ...(signal === undefined ? {} : { signal }),
      retainFailedClose: (owner) => {
        lease = new AnalysisCleanupLease(() => owner.close(), [path]);
      },
    });
  } catch (cause: unknown) {
    if (cause instanceof RegularFileCleanupFailure && lease !== undefined)
      throw new ArtifactFileCleanupFailure(cause, lease);
    const failure = hostReadFailure(cause);
    if (failure !== cause) throw failure;
    const read = stableFileHashCause(cause);
    if (!(cause instanceof StableFileHashFailure) || !isRefusedRead(read))
      throw cause;
    return `${path} could not be read: ${errorMessage(read)}`;
  }
};

/**
 * The `.deb` file the caller says installed the application: its control
 * fields from `dpkg-deb --field`, then its SHA-256 and size, recorded only
 * when it holds the installed package's name, version and architecture;
 * otherwise why not. The file itself is never copied.
 */
export const inspectPackageFile = async (
  path: string,
  installed: DesktopPackage,
  runQuery: QueryRunner,
  signal: AbortSignal | undefined,
): Promise<PackageFileFacts> => {
  const refused = (reason: string): PackageFileFacts => ({
    package_file_reason: reason,
  });
  if (
    installed.kind !== "deb" ||
    installed.version === null ||
    installed.architecture === null
  )
    return refused(
      `dpkg reports no installed version of the application (${installed.kind}${installed.name === null ? "" : ` ${installed.name}`}), so ${path} was not matched against it`,
    );
  const regularFile = await hostFileKind(path);
  if (regularFile === null)
    return refused(
      `${path} could not be checked, so it was not read as a file`,
    );
  if (!regularFile) return refused(`${path} is not a regular file`);
  // dpkg-deb and the hash read the file apart; its identity must hold across both.
  const before = await stat(path).catch(() => undefined);
  if (before === undefined) return refused(`${path} could not be read`);
  const outcome = await queryUtf8Text(
    runQuery,
    "dpkg-deb",
    ["--field", path, ...PACKAGE_FILE_FIELDS],
    signal,
  );
  if (outcome.kind === "missing")
    return refused(
      `dpkg-deb is not installed, so the control fields of ${path} were not read`,
    );
  if (outcome.kind === "undecodable")
    return refused(
      `dpkg-deb returned invalid UTF-8 in the control fields of ${path}`,
    );
  if (outcome.kind !== "read")
    return refused(`dpkg-deb could not read ${path} as a Debian package`);
  const fields = parseDpkgDebFields(outcome.text);
  if (fields === undefined)
    return refused(
      `dpkg-deb did not report the Package, Version and Architecture of ${path}`,
    );
  const mismatch = packageFileMismatch(fields, installed);
  if (mismatch !== undefined) return refused(`${path} ${mismatch}`);
  const hashed = await hashPackageFile(path, signal);
  if (typeof hashed === "string") return refused(hashed);
  if (!sameRegularFileState(hashed.state, before))
    return refused(
      `${path} changed while it was read, so its control fields and its hash could describe different files`,
    );
  return {
    package_file: {
      name: basename(path),
      sha256: hashed.sha256,
      size: hashed.bytes,
      ...fields,
      ...(await dependencyProviders(fields, runQuery, signal)),
    },
  };
};
