// Dynamic overrides on top of app.json.
// ANDROID_VERSION_CODE is injected by CI so every published APK installs as an upgrade.
module.exports = ({ config }) => {
  const versionCode = parseInt(process.env.ANDROID_VERSION_CODE || '', 10);
  if (Number.isInteger(versionCode) && versionCode > 0) {
    config.android = { ...config.android, versionCode };
  }
  return config;
};
