/**
 * The manifest of each browser. manifest.json is the Chrome manifest (MV3):
 * its background is a service worker only, because Chrome warns about
 * background.scripts. Firefox does not run a service worker in an extension
 * and needs background.scripts, so its manifest is made from the Chrome one.
 */
type Manifest = { background?: { scripts?: string[]; service_worker?: string } } & Record<
  string,
  unknown
>;

export function chromeManifest(m: Manifest): Manifest {
  const { service_worker } = m.background ?? {};
  return { ...m, background: { service_worker } };
}

export function firefoxManifest(m: Manifest): Manifest {
  const { service_worker } = m.background ?? {};
  return { ...m, background: { scripts: service_worker === undefined ? [] : [service_worker] } };
}
