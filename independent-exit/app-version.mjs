// Release metadata is generated inside the integrity-protected app archive.
export function versionInfo(version, release, packaged = false) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid application version');
  if (packaged && (!release || release.version !== version || !/^[a-f0-9]{40}$/.test(release.commit)))
    throw Error('Packaged version information is missing or inconsistent');
  return Object.freeze({ version, build: packaged ? release.commit.slice(0, 7) : 'development' });
}
