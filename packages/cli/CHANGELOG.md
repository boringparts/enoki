# @boringparts/enoki

## 0.1.1

### Patch Changes

- Attach static `enoki-edge` musl archives and `SHA256SUMS` atomically during GitHub Release creation for Immutable Releases compatibility, and publish the multi-architecture center container image alongside the CLI release.

## 0.1.0

### Minor Changes

- Release the Enoki command line interface as a single public package. It bundles
  the private core workspace into `dist/cli.js` and installs with only public npm
  dependencies.
