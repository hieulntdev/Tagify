# Release process

For v1.5.0, use the [published release](https://github.com/hieulntdev/Tagify/releases/tag/v1.5.0) and its corresponding source archive. The archive includes the build instructions for that version. The steps here describe how to prepare a future candidate.

## Release versioning

Tagify uses [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html). Keep the current version during development and test builds. Record pending changes under `Unreleased` in [CHANGELOG.md](../CHANGELOG.md).

For a new release, compare all changes with the latest published release. Increment MAJOR for incompatible changes, MINOR for compatible features or substantial improvements, or PATCH for compatible fixes and maintenance. Use the highest applicable increment and reset the components to its right to zero. Keep the same target on retries. Follow the version and release rules in `AGENTS.md` in the repository and see the [native build guide](BUILD.md) for the required inputs.

## Community release

1. **Open source preparation.** Confirm rights for the code, assets, dependencies and vendor sources. Review previous distributions and retain third-party terms. Check current runtime advisories and refresh the [input lock](../scripts/build-inputs.lock.json) with verified inputs. See the [Node build instructions](BUILD.md#node-runtime) for the OpenSSL fix.
2. **Build release.** Use the native Apple Silicon Mac with APFS, the locked archives and a fresh absolute `CARGO_TARGET_DIR` under `build/release/.staging/`. Set `MUSIC_METADATA_BUILD_CATEGORY=release` and run the command below. The default Tauri configuration uses ad-hoc signing for macOS ARM64. The DMG has no Developer ID signature and is not notarized. Gatekeeper may block installation. Keep macOS security controls enabled.
3. **Basic release test.** Copy the app, DMG and matching `.desktop-build/artifact-aarch64-apple-darwin.json` as `provenance.json` to a staging directory. Run `node scripts/verify-artifact.js <directory>` before and after copying to `build/release/macos/arm64/<version>/`. Install from that DMG and test startup, both sidecars, metadata, artwork, lyrics, Auto Match, settings, cache, credentials, upgrade, recovery and data integrity using isolated test data. Reuse prior results for unaffected areas.
4. **GitHub release.** Review the source diff and obtain owner approval for the exact public source before committing, pushing and tagging. Prepare release notes and the matching corresponding source, build instructions, vendor sources, patches, licenses, notices and candidate SBOM. Verify the hashes and attach the tested DMG and matching assets to a draft. Wait for owner approval of the final hashes before publication.

```sh
APPLE_SIGNING_IDENTITY=- npm run build -- --bundles app,dmg -- --locked
```

The [manual workflow](../.github/workflows/native-release.yml) is optional. It requires the approved commit on `main` in both `TAGIFY_SOURCE_APPROVED_SHA` and `TAGIFY_WAVE1_BUILD_SHA`, a protected `tagify-wave-1` environment and a native `tagify-release` runner. It verifies the build locally with read-only repository access. Prepare the locked archives, source snapshot, inventory and reviewed hashes on that runner before dispatch.

## Source snapshot and inventory

Before a release build, stage the reviewed project files. The snapshot uses Git-tracked paths and reads their working-tree contents. Check that both match the approved source. Prepare a directory containing the reviewed `vendor/` sources and a CycloneDX 1.6 inventory for the target. Include the normal Cargo graph, Node and V8 vendors, Node's Rust crates, Rust std, Python, native codecs, assets and system dependencies. Record the evidence and notice sections for each component. For the eight Apple SDK binding crates, use the pinned Cargo.lock entries and fetch the sources with Cargo.

Use absolute paths. Set `vendor_root` to the parent of `vendor/`, `TAGIFY_RELEASE_SOURCE` to a new snapshot directory and `TAGIFY_RELEASE_INVENTORY` to the reviewed inventory file. Create a fresh source snapshot outside the checkout and set the reviewed inventory and vendor manifest hashes before invoking the release build.

```sh
node scripts/release-evidence.js "$vendor_root" "$TAGIFY_RELEASE_SOURCE"
export TAGIFY_RELEASE_SOURCE TAGIFY_RELEASE_INVENTORY
export TAGIFY_RELEASE_INVENTORY_SHA256 TAGIFY_VENDOR_MANIFEST_SHA256
```

The vendor manifest hash covers the lines containing `  vendor/` in the snapshot's SHA256SUMS, including their line endings. The build checks source files, locked inputs, component coverage and notices. It writes the corresponding source archive, linker map, compiled library evidence and installer SBOM under `CARGO_TARGET_DIR`. Keep the raw map and local build records private. The inventory includes possible static inputs and build tools. Thin LTO can inline or discard code, so the inventory records uncertainty about final symbol inclusion.

After verification, set `candidate` to the verified directory containing the app, DMG and provenance. Retain the locked Node executable, staging directory, sidecars and provenance. Set `TAGIFY_CORRESPONDING_SOURCE_SHA256` and `TAGIFY_SBOM_SHA256` to the reviewed output hashes. Use the archive and SBOM from that build and a fresh asset directory outside the checkout.

```sh
node scripts/prepare-release-assets.js "$candidate" "$CARGO_TARGET_DIR/corresponding-source.tar.gz" "$CARGO_TARGET_DIR/THIRD_PARTY_COMPONENTS.json" "$assets"
```

## Final checks

Use fresh staging for each attempt. Verify the bundle version, architecture, signatures and hashes of the executable, sidecars and DMG against the same run's provenance. Preserve the previous verified set until the new set passes. On failure, retain the evidence and retry the same version.

Compare the approved Git tree with the archive, allowing for the documented exclusions of agent instructions and the separately supplied generated SBOM. Check the manifest and vendor hashes, notices, provenance, installer and corresponding source together. Keep the original evidence local. Stop on mismatches or unresolved rights, security, integrity or runtime issues.

Include the [license](../LICENSE), [grant](../COPYING.md), third-party licenses and notices, source and build instructions with the release. Use the SBOM from this release build. Record signing and verification limitations in the notes. Keep the release in draft until the owner approves the exact asset hashes.
