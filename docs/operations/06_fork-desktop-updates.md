# Fork desktop updates

Every push to `dev`, including a force-push after a rebase, runs
`.github/workflows/fork-desktop-release.yml`. It builds `T3 v2.local` for Windows and for x64 Linux
(AppImage and `.deb`) and publishes them as one prerelease on the fork, so a failed build on either
system holds back both. Installed copies find it within about five minutes,
download it unless the network is metered, and show the usual update button. Nothing installs until
you press it.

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
- An installed copy always uses `~/.t3.v2`. An update replaces the install folder, and with it any
  `.t3code-install.json` that named another home.

## Things that break it

- **Never push upstream's `v*-nightly.*` tags to the fork.** The updater would offer them.
- Do not delete the `update-feed` release. It names the newest build.
- Do not rename the workflow file. Its run number is part of the version and would start again at 1,
  so a second push on the same day would look older than the first.

## Undoing an update

Before each install the app copies its database to `~/.t3.v2/userdata/update-backup`, replacing the
previous copy. If there is no room for it, the update does not install. To go back:

1. Quit T3 v2.local.
2. In `~/.t3.v2/userdata`, move `statev2.sqlite` and its `-wal` and `-shm` files aside, then copy the
   contents of `update-backup` in their place. Work done since the update is only in the files you
   moved.
3. Install an earlier release: run its Windows installer, install its `.deb`, or replace the
   AppImage. The five newest releases are kept.

To stop other copies from taking a bad build, delete its release and tag, then run
`gh release delete-asset update-feed nightly.json`.
