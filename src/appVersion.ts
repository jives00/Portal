import type { FastifyInstance } from 'fastify';
import { TtlCache } from './cache';
import { getJson, UpstreamError } from './http';

/** The Android app's updater: the newest APK release on GitHub, the way Quest does it. */
const LATEST = 'https://api.github.com/repos/jives00/portal/releases/latest';

export interface Release {
  tag_name: string;
  assets: { name: string; browser_download_url: string }[];
}

export function apkOf(release: Release): { tag: string; apkUrl: string } | null {
  const apk = release.assets.find((a) => a.name.endsWith('.apk'));
  return apk ? { tag: release.tag_name, apkUrl: apk.browser_download_url } : null;
}

export function appVersion(app: FastifyInstance) {
  // GitHub allows 60 anonymous calls an hour.
  const cache = new TtlCache<Release>(5 * 60e3);
  app.get('/api/app/version', async (_req, reply) => {
    const release = await cache.get('latest', () =>
      getJson<Release>(LATEST, { 'User-Agent': 'portal-server', Accept: 'application/vnd.github+json' }));
    const found = apkOf(release);
    if (!found) throw new UpstreamError('No APK in the latest release', 404);
    return reply.send(found);
  });
}
