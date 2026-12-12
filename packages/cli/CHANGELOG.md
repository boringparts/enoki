# @boringparts/enoki

## 0.4.0

### Minor Changes

- Split node detail and topology drawer views into auto-hiding overview, network, collection, and guardrail tabs, move scoped addresses out of the node header with host addresses collapsed by default, and expose readonly `LensNodeReader.addresses()` in `@enoki/sdk`.
- Render web UI timestamps, charts, timeline inputs, and 90-day probe availability tables in the browser's local timezone, and add an optional IANA `tz` query parameter to probe availability HTTP endpoints.

## 0.3.0

### Minor Changes

- Configure the web title and favicon with `ENOKI_WEB_TITLE` and `ENOKI_WEB_FAVICON`. The browser remembers its theme and applies it on first paint.
- Pinch to zoom the topology on touchscreens, or use the canvas controls. The browser remembers whether to show probe links.
- Show probes in both endpoint overviews, and highlight TypeScript in source and revision diffs.

### Patch Changes

- Match the probe-link toggle background to the other topology buttons in both themes.
- Use route-specific loading skeletons and consistent empty and error states. Fix chart bars turning white when moving the pointer across them.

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
