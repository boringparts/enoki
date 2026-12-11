# @boringparts/enoki

## 0.2.0

### Minor Changes

- Add the Edge first-install script and manual online upgrades. Verify release archives with `SHA256SUMS` and keep `service upgrade --from` available for migrating existing installations.
- Replace the legacy checks with probes, alerts, and named SMTP and webhook notification sinks. Update workspace rules and scripts that use the previous check model before upgrading. Use `enoki diag` and `enoki sink` to inspect diagnostics and manage sinks.
- Improve topology layout and LAN membership, add a probe-link visibility control, and remove the return button from node details.
- Improve observation uploads, replay after outages, and history retention.

## 0.1.1

### Patch Changes

- Attach static `enoki-edge` musl archives and `SHA256SUMS` atomically during GitHub Release creation for Immutable Releases compatibility, and publish the multi-architecture center container image alongside the CLI release.

## 0.1.0

### Minor Changes

- Release the Enoki command line interface as a single public package. It bundles
  the private core workspace into `dist/cli.js` and installs with only public npm
  dependencies.
