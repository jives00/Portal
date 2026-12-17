import { describe, expect, it } from 'vitest';
import { apkOf } from '../src/appVersion';

describe('apkOf', () => {
  it('takes the APK asset and its tag', () => {
    expect(apkOf({ tag_name: 'apk-v1.0.0', assets: [{ name: 'notes.txt', browser_download_url: 'a' }, { name: 'portal.apk', browser_download_url: 'b' }] }))
      .toEqual({ tag: 'apk-v1.0.0', apkUrl: 'b' });
  });
  it('is null when a release has no APK', () => {
    expect(apkOf({ tag_name: 'apk-v1.0.0', assets: [] })).toBeNull();
  });
});
