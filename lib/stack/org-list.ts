/**
 * An organization-list deploy param (devAgentBedrockOrgs, devAgentSandboxOrgs): a comma-separated
 * list whose entries are org ids (UUIDs) or `*` (« every org », understood by the connector).
 *
 *   absent or blank → [] (the feature is off).
 *   UUIDs and/or `*` → the trimmed entries, in order (joined with "," they become the env var verbatim).
 *   anything else → throws (a typo must not deploy as "off").
 */
export const ALL_ORGS = "*";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseOrgList(param: string): string[] {
  const raw = process.env[param];
  if (raw === undefined || raw.trim() === "") return [];
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0 || ids.some((id) => id !== ALL_ORGS && !UUID.test(id))) {
    throw new Error(`${param}: expected comma-separated org ids (UUIDs) or "*" (every org)`);
  }
  return ids;
}
