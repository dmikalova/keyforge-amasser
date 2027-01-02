/**
 * Capabilities are the features that this build of the extension can use. The
 * pages of keyforge.cards read them from the HELLO message and show a new
 * option only if the capability is there, so that an old extension never gets
 * an option that it cannot use. Add a name here when its feature ships.
 */
export const capabilities: readonly string[] = [
  "scan",
  "locations",
  "scan-name",
  "scan-dismiss-all",
  "scan-stage",
  "import-archivist",
  "scan-account",
  "scan-edit-location",
  "mv-record-sync",
  "scan-archivist",
  "scan-assign",
];
