# Windows release build

Use 64-bit Windows, Python, npm, Node.js 24.22.3 and the .NET Framework C# compiler. The build needs the npm registry and the pinned Python embeddable distribution. Pass a cached Python ZIP with `--python-embed` to use the same SHA-256 check as for a download. Extract `resources/app.asar` from the official Harness Desktop 0.2.3-alpha.3 distribution and pass its `dsh` directory. This supplies the Desktop runtime dependencies for the release tests.

```powershell
$bridgeVersion = Read-Host 'Bridge version to build (without v)'
$harnessRuntime = Read-Host 'Extracted app.asar dsh directory'
python scripts/build_windows_release.py --version $bridgeVersion --harness-runtime $harnessRuntime
```

The builder packs the plugin, Python companion, private Python runtime, Chrome extension and both installation guides. It tests the actual plugin package with the Harness CLI for every version declared in the plugin’s peer dependencies. The tests use scripted Arena replies. Each scenario must run successfully. Distribute the installer and manual ZIP together from `dist/`.

For the development test suites, first install the pinned Harness checkout and dependencies described in the [adapter guide](harness-adapter/README.md) and [plugin guide](desktop-plugin/README.md).

```powershell
python -m unittest discover
python -m unittest discover -s windows-setup/tests
node --test browser-extension/tests/*.test.cjs desktop-plugin/test/*.test.mjs harness-adapter/test/*.test.mjs
```
