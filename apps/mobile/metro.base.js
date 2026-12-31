const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");
const extraThemes = require("./generated-uniwind-theme-names.json");

/** @type {import("expo/metro-config").MetroConfig} */
const config = getDefaultConfig(__dirname);
const workspaceRoot = path.resolve(__dirname, "../..");
const generatedLicenseModuleRoot = path.join(__dirname, ".generated", "third-party-licenses");
const escapedWorkspaceRoot = workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const generatedDeviceStreamRoot = path.join(__dirname, ".generated", "device-stream");
const generatedPreviewStreamRoot = path.join(__dirname, ".generated", "preview-stream");
const ignoredWorkspaceDirs = [
  "\\.git",
  "\\.repos",
  "\\.t3-dev",
  "\\.logs",
  "\\.plans",
  "\\.macroscope",
  "\\.claude-work-test",
  "\\.idea",
  "\\.vscode",
  "output",
  "experiments",
  "release",
  "docs",
];

config.watchFolders = [...new Set([...(config.watchFolders ?? []), workspaceRoot])];
config.resolver = {
  ...config.resolver,
  blockList: [
    ...(Array.isArray(config.resolver?.blockList)
      ? config.resolver.blockList
      : config.resolver?.blockList
        ? [config.resolver.blockList]
        : []),
    new RegExp(`${escapedWorkspaceRoot}[/\\\\]\\.t3[/\\\\].*`),
    // Gradle can delete these scratch dirs during a crawl, causing ENOENT.
    /[/\\]\.cxx[/\\].*/,
    // Crawling unrelated workspace trees can exhaust file descriptors on Windows.
    new RegExp(`${escapedWorkspaceRoot}[/\\\\](?:${ignoredWorkspaceDirs.join("|")})[/\\\\].*`),
    /[/\\]android[/\\](?:build|\.gradle|\.kotlin)[/\\].*/,
  ],
  extraNodeModules: {
    ...config.resolver?.extraNodeModules,
    "@t3tools/mobile-third-party-licenses": generatedLicenseModuleRoot,
    "@t3tools/mobile-device-stream": generatedDeviceStreamRoot,
    "@t3tools/mobile-preview-stream": generatedPreviewStreamRoot,
  },
};

module.exports = withUniwindConfig(config, {
  cssEntryFile: "./global.css",
  extraThemes,
  polyfills: { rem: 14 },
});
