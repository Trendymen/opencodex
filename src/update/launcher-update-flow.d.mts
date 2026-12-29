import type { transactionalNpmUpdate } from "./transactional-install.mjs";

type NpmActivation = Parameters<typeof transactionalNpmUpdate>[0]["activation"];

export declare function openLauncherActivation(options: {
  home: string;
  packageDir: string;
  currentVersion: string | undefined;
  targetVersion?: string;
  snapshotRequired: boolean;
  authorize?: () => boolean;
}): NpmActivation & {
  abort: () => unknown;
  commit: () => unknown;
  release: () => void;
};
export declare function confirmServingActivation(options: {
  home: string;
  packageDir: string;
  version: string;
  attempt: string;
}): boolean;
export declare function updateContention(home: string): string;
