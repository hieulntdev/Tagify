# Contributing to Tagify

## Issues

Use [GitHub Issues](https://github.com/hieulntdev/Tagify/issues) for bugs and feature requests. For a bug, include the version from About, OS, architecture, reproduction steps and expected and actual results. For an idea, describe the workflow, proposed change, benefit and alternatives.

Use synthetic examples. Remove credentials, personal paths, library data and private audio from reports. Follow the [security policy](SECURITY.md) for vulnerabilities.

## Development

1. Read the [project rules](AGENTS.md), [architecture](docs/ARCHITECTURE.md) and [development setup](docs/DEVELOPMENT.md#setup). Use the [design system](DESIGN.md) for interface work.
2. Keep changes focused. Follow the module's conventions, reuse existing helpers and preserve IPC contracts and profile compatibility. Discuss dependency changes before introducing them.
3. Use an [isolated test profile](docs/DEVELOPMENT.md#profiles) and synthetic fixtures. Preserve original audio. Test metadata changes through Preview & Save with a separate output folder.
4. Run the [relevant tests](docs/DEVELOPMENT.md#tests). Include a regression case for reproducible bugs. For documentation, check links, commands and consistency with the implementation.
5. Review the diff and open a pull request with the reason, affected components, test results and platform limits. Update the relevant guides. Keep generated packages, profiles, credentials, logs and internal reports out of Git.

## Contribution licensing

Contributions to Tagify code use GPL-3.0-or-later. Read [COPYING](COPYING.md) and [LICENSE](LICENSE). Submit only material you have permission to contribute and identify any third-party code, assets and license terms.
