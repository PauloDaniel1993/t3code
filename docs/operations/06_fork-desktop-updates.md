# Fork desktop updates

Every push to `dev`, including a force-push after a rebase, runs
`.github/workflows/fork-desktop-release.yml`. It builds `T3 v2.local` for Windows and for x64 Linux
(AppImage and `.deb`) and publishes them as one prerelease on the fork, so a failed build on either
system holds back both. Installed copies find it within about five minutes,
download it unless the network is metered, and show the usual update button. Nothing installs until
you press it.

On an Apple Silicon Mac the update button builds the new version on that Mac instead, because GitHub
often has no free Mac to build on. The release only tells the app that the version exists. One press
builds it in the background, usually for one to two minutes, and then restarts the app.

## Setup

- Repository variables on the fork, with the values from `.env.local`: `T3CODE_CLERK_PUBLISHABLE_KEY`,
  `T3CODE_CLERK_JWT_TEMPLATE`, `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`, `T3CODE_RELAY_URL`.
- A copy made by `scripts/install-desktop-build.ts` has no update feed. Quit it and run the installer
  from the newest release once. That installs to its own folder and keeps using `~/.t3.v2`. Pin the
  new app, then delete the old folder.
- On Linux, install one of:
  - the `.deb`, on Debian or Ubuntu: `sudo apt install ./T3-Code-v2-local-*.deb`. Each update asks for
    your password.
  - the AppImage: put it where you want to keep it, run `chmod +x` on it and start it. An update
    replaces that file, so its folder must be writable.
- On a Mac, `~/.t3.v2/mac-build` must hold these three files. Then run
  `apps/desktop/resources/update-mac-app.sh build <version> ~/.t3.v2/mac-build` once and move the app
  it built to Applications. The Mac also needs `fnm`, `rustup` and the Command Line Tools.
  - `env`: the four values above plus `T3CODE_DESKTOP_UPDATE_REPOSITORY` and `T3CODE_TELEMETRY_CHANNEL=dev`.
  - `signing.keychain-db` and `signing.password`: a keychain with a self-signed code signing
    certificate, and its password. Without a stable signature macOS forgets the app's permissions and
    its Keychain access on every update.
- An installed copy always uses `~/.t3.v2`. An update replaces the install folder, and with it any
  `.t3code-install.json` that named another home.

## Things that break it

- **Never push upstream's `v*-nightly.*` tags to the fork.** The updater would offer them.
- Do not delete the `update-feed` release. It names the newest build.
- Keep a Mac's signing certificate. After a change of certificate, macOS asks for every permission again.
- Do not rename the workflow file. Its run number is part of the version and would start again at 1,
  so a second push on the same day would look older than the first.

## Undoing an update

Before each install the app copies its database to `~/.t3.v2/userdata/update-backup`, replacing the
previous copy. If there is no room for it, the update does not install. To go back:

1. Quit T3 v2.local.
2. In `~/.t3.v2/userdata`, move `statev2.sqlite` and its `-wal` and `-shm` files aside, then copy the
   contents of `update-backup` in their place. Work done since the update is only in the files you
   moved.
3. On a Mac, quit the app and put `~/.t3.v2/mac-build/previous.app` back in Applications. Elsewhere,
   install an earlier release: run its Windows installer, install its `.deb`, or replace the
   AppImage. The five newest releases are kept.

To stop other copies from taking a bad build, delete its release and tag, then run
`gh release delete-asset update-feed nightly.json`.
