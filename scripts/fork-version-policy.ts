import { forkBaseVersion } from "../src/fork/version-policy.mjs";

const FORK_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-ben\.([1-9]\d*)$/;

export function forkVersionTagError(
  version: unknown,
  tags: readonly string[],
  tagIsAncestorOfHead: (tag: string) => boolean = () => false,
): string | null | undefined {
  const base = forkBaseVersion(version);
  if (!base || typeof version !== "string") return undefined;
  const baseTag = `v${base}`;
  if (!tags.includes(baseTag)) return `fork version ${version} has no official ${baseTag} base tag`;

  const revision = Number(FORK_VERSION_RE.exec(version.trim())![4]);
  const highestRevision = Math.max(0, ...tags
    .filter(tag => tag.startsWith("v") && forkBaseVersion(tag.slice(1)) === base)
    .map(tag => Number(FORK_VERSION_RE.exec(tag.slice(1))![4]))
    .filter(Number.isSafeInteger));
  if (highestRevision > revision) {
    return `fork revision ben.${revision} is behind existing ben.${highestRevision}`;
  }

  const currentTag = `v${version}`;
  return tags.includes(currentTag) && !tagIsAncestorOfHead(currentTag)
    ? `fork version ${version} tag is not on HEAD history`
    : null;
}
