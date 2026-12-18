/** The config and log paths as Help and Debug show (and copy) them. Pure. */

/** On Windows the folder is shown by its environment name: it opens in Explorer and carries no user name. */
function displayPaths({ platform, appData, tmp, config, log }) {
  const short = (file) => {
    if (platform !== 'win32') return file;
    for (const [dir, name] of [[tmp, '%TEMP%'], [appData, '%APPDATA%']]) {
      if (dir && file.toLowerCase().startsWith(`${dir.toLowerCase()}\\`)) return `${name}${file.slice(dir.length)}`;
    }
    return file;
  };
  return { config: short(config), log: short(log) };
}

module.exports = { displayPaths };
