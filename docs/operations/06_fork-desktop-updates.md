# Fork desktop updates

Every push to `dev`, including a force-push after a rebase, runs
`.github/workflows/fork-desktop-release.yml`. It builds `T3 v2.local` for Windows and for x64 Linux
(AppImage and `.deb`), plus the [server packages](#servers), and publishes them as one prerelease on
the fork, so one failed build holds back all of them. The [Android app](#android-phone) builds on its
own and joins that release when it is done. Installed copies find it within about five minutes,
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

## Servers

A machine that runs T3 without the app, such as a worker, installs the server package from the same
release: x64 Linux, x64 Windows or Apple Silicon Mac. It then shows the usual update button in every
app. The update backs up the database, waits for running agents, and goes back to the old version if
the new one does not start. To set one up on Linux or a Mac:

```sh
curl -fsSL https://raw.githubusercontent.com/PauloDaniel1993/t3code/dev/scripts/install.sh |
  T3CODE_CHANNEL=nightly sh
~/.local/bin/t3 service install
```

On Windows, run `$env:T3CODE_CHANNEL = 'nightly'`, pipe `scripts/install.ps1` to `iex` the same way,
then `t3 service install`.

- Settings go in `service.env` in the T3 home, such as `T3CODE_LAN=true` and `T3CODE_PORT=3773`. A new
  service listens only on its own machine until you change that.
- A server that runs from source keeps saying it needs a manual update. Stop that service first, then
  install this one with the same T3 home.
- On a Mac, allow `t3` under Privacy & Security > Local Network once. Until then its agents cannot
  reach other machines at home. Updates keep the permission because the service's own program stays
  in place.
- Linux builds the Mac package and signs it with `rcodesign`. Nothing in the release can run it, so a Mac is its first test.

## Android phone

The release also carries `T3-Code-Preview-<version>.apk` (arm64), some minutes after the other files.
[Obtainium](https://github.com/ImranR98/Obtainium) on the phone finds it and offers the update:

1. Install Obtainium from its releases page and allow it to install apps.
2. Add `https://github.com/PauloDaniel1993/t3code` there, with **Include prereleases** turned on.

- Each build installs over the last one, older ones too, and keeps the app's data. All of them have
  version code 1 and the development key that Expo's Android template comes with. That key is public, so
  install the app only from this repository's releases.
- The `T3CODE_ANDROID_GOOGLE_SERVICES_JSON` secret holds the `google-services.json` of your own Firebase
  project, which [phone notifications](../user/remote-access.md#notifications-from-your-own-firebase-project) need. A build without it fails.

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
