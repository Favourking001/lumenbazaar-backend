export function getReleaseCommit() {
  // Empty values count as unset so a blank platform variable does not mask
  // a real commit provided through the fallback variable.
  return process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || "unknown";
}
