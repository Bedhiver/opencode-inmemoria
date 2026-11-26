// Drop common credential forms at external boundaries. Semantic omissions are
// also required of explorers and authors: an arbitrary string has no intrinsic type.
export function omitCredentials(text: string) {
  const privateKeyBlock = /-----BEGIN [^\n]*PRIVATE KEY-----.*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gis
  const authorizationCredential = /\b(?<scheme>Bearer|Basic)\s+[A-Za-z0-9+/_.=~-]{5,}/gi
  const assignedCredential = /(?<assignment>(?:password|passwd|api[-_]?key|secret|access[-_]?token|auth[-_]?token|client[-_]?secret)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi
  const addressPassword = /(?<userPrefix>\/\/[^/\s:@]+:)[^/@\s]+@/g
  const providerCredential = /\b(?:sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w+|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]+)/g

  return text
    .replace(privateKeyBlock, "[private key omitted]")
    .replace(authorizationCredential, "$<scheme> [omitted]")
    .replace(assignedCredential, "$<assignment>[omitted]")
    .replace(addressPassword, "$<userPrefix>[omitted]@")
    .replace(providerCredential, "[omitted]")
}
