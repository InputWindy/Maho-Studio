// Version parsing and range matching for tool compatibility checks.
//
// The grammar is the useful subset of the semver range language that desktop DCC toolchains
// actually use in configuration files, implemented locally because this repository takes zero
// third-party dependencies:
//
//   range        := alternative ( "||" alternative )*
//   alternative  := comparator ( ( "," | whitespace ) comparator )*
//   comparator   := ( ">=" | "<=" | ">" | "<" | "=" | "^" | "~" )? version
//   version      := number ( "." ( number | "x" | "X" | "*" ) ){0,2} ( "-" prerelease )?
//
// A comparator without an operator is a prefix match: "3.6" accepts 3.6.5 and rejects 3.7.0,
// "^3.6.5" accepts >=3.6.5 <4.0.0, "~3.6.5" accepts >=3.6.5 <3.7.0.

const COMPARATOR_PATTERN = /^(>=|<=|>|<|=|\^|~)?(.+)$/;
const VERSION_PATTERN = /^(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/;

/** Parse a version string such as "3.6.5" or "v20.11.1" into numeric segments. */
export function parseVersion(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim().replace(/^[vV]/, "");
  const match = VERSION_PATTERN.exec(trimmed);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined || isWildcard(match[2]) ? 0 : Number(match[2]),
    patch: match[3] === undefined || isWildcard(match[3]) ? 0 : Number(match[3]),
    prerelease: match[4] === undefined ? null : match[4],
    precision: [match[2], match[3]].reduce((count, segment) => count + (segment === undefined || isWildcard(segment) ? 0 : 1), 1),
    wildcardMinor: match[2] !== undefined && isWildcard(match[2]),
    wildcardPatch: match[3] !== undefined && isWildcard(match[3]),
  };
}

function isWildcard(segment) {
  return segment === "x" || segment === "X" || segment === "*";
}

/** Compare two parsed versions, returning -1, 0 or 1. Prereleases sort before their release. */
export function compareVersions(left, right) {
  for (const segment of ["major", "minor", "patch"]) {
    if (left[segment] !== right[segment]) return left[segment] < right[segment] ? -1 : 1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  return left.prerelease < right.prerelease ? -1 : 1;
}

/**
 * Parse a range expression into alternatives of comparators.
 *
 * Throws a plain Error with a precise message when the expression cannot be understood, so
 * callers can turn it into a validation failure rather than silently accepting everything.
 */
export function parseVersionRange(rangeText) {
  if (typeof rangeText !== "string" || rangeText.trim() === "") {
    throw new Error("version range must be a non-empty string");
  }
  const alternatives = rangeText
    .split("||")
    .map((alternative) => alternative.trim())
    .filter((alternative) => alternative !== "")
    .map((alternative) => {
      const tokens = alternative.split(/[\s,]+/).filter(Boolean);
      if (tokens.length === 0) throw new Error(`version range alternative "${alternative}" is empty`);
      return tokens.map(parseComparator);
    });
  if (alternatives.length === 0) throw new Error("version range must contain at least one comparator");
  return { alternatives, source: rangeText };
}

function parseComparator(token) {
  const match = COMPARATOR_PATTERN.exec(token);
  if (!match) throw new Error(`unsupported version comparator "${token}"`);
  const operator = match[1] === undefined ? "=" : match[1];
  const versionText = match[2];
  const version = parseVersion(versionText);
  if (version === null) throw new Error(`cannot parse the version "${versionText}" in comparator "${token}"`);
  return { operator, version, prefix: match[1] === undefined || match[1] === "=" };
}

function matchesComparator(candidate, comparator) {
  const subject = comparator.version;
  switch (comparator.operator) {
    case ">=":
      return compareVersions(candidate, subject) >= 0;
    case "<=":
      return compareVersions(candidate, subject) <= 0;
    case ">":
      return compareVersions(candidate, subject) > 0;
    case "<":
      return compareVersions(candidate, subject) < 0;
    case "^":
      return matchesCaret(candidate, subject);
    case "~":
      return matchesTilde(candidate, subject);
    case "=":
      return matchesPrefix(candidate, subject, comparator.prefix);
  }
  return false;
}

function matchesCaret(candidate, subject) {
  if (compareVersions(candidate, subject) < 0) return false;
  const upper = { major: 0, minor: 0, patch: 0, prerelease: null };
  if (subject.major > 0) {
    upper.major = subject.major + 1;
  } else if (subject.minor > 0) {
    upper.minor = subject.minor + 1;
  } else {
    upper.patch = subject.patch + 1;
  }
  return compareVersions(candidate, upper) < 0;
}

function matchesTilde(candidate, subject) {
  if (compareVersions(candidate, subject) < 0) return false;
  const upper = { major: subject.major, minor: subject.minor + 1, patch: 0, prerelease: null };
  return compareVersions(candidate, upper) < 0;
}

function matchesPrefix(candidate, subject, prefix) {
  if (prefix === true && (subject.precision < 3 || subject.wildcardMinor || subject.wildcardPatch)) {
    if (candidate.major !== subject.major) return false;
    if (subject.precision >= 2 && !subject.wildcardMinor && candidate.minor !== subject.minor) return false;
    if (subject.precision >= 3 && !subject.wildcardPatch && candidate.patch !== subject.patch) return false;
    return true;
  }
  return compareVersions(candidate, subject) === 0;
}

/** True when `versionText` satisfies `rangeText`. Returns false for unparsable versions. */
export function satisfiesVersionRange(versionText, rangeText) {
  const candidate = parseVersion(versionText);
  if (candidate === null) return false;
  const range = parseVersionRange(rangeText);
  return range.alternatives.some((comparators) =>
    comparators.every((comparator) => matchesComparator(candidate, comparator)),
  );
}

/** Validate a range expression without matching anything; throws when it is unsupported. */
export function assertVersionRange(rangeText) {
  parseVersionRange(rangeText);
  return rangeText;
}
