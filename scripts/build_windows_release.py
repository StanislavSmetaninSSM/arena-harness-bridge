"""Build the Windows installer and its manual ZIP from the bridge source checkout."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.request import urlopen
import xml.etree.ElementTree as ET
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SETUP_NAME = "Arena-Harness-Bridge-Setup.exe"
# Windows embeddable package (64-bit), https://www.python.org/downloads/release/python-31410/
PYTHON_URL = "https://www.python.org/ftp/python/3.14.10/python-3.14.10-embed-amd64.zip"
PYTHON_SHA256 = "90905e64a840557d8c1bc4f5b74db3d7ee85e3ffb217611cac1c7813acea4159"
PLUGIN_FILES = (
    "companion.mjs", "cordis.patch.yml", "incoming-audio.mjs", "index.mjs", "outgoing-image.mjs",
    "original-files.mjs", "original-files.client.js",
    "package.json", "pairing.mjs", "pairing.ps1", "provider.mjs", "registry-sdk.mjs", "tool-help.mjs", "README.md",
)
EXTENSION_FILES = (
    "adapter.js", "content.js", "core.js", "generated-images.js", "manifest.json",
    "native-questions.js", "popup.html", "popup.js", "raw-reply.js",
    "THIRD_PARTY_NOTICES.txt", "worker.js",
)


def check_headless_release(npm, package, plugin_manifest, bundled_runtime=None):
    """Exercise the candidate tarball using every supported Harness CLI before publishing the ZIP."""
    peers = plugin_manifest["peerDependencies"]
    harness_packages = ["@deepseek-ai/dsh", *(name for name in peers if name.startswith("@deepseek-ai/dsh-"))]
    peer_spec = peers["@deepseek-ai/dsh-llm"]
    for entry in peer_spec.split("||"):
        version = entry.strip()
        if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[\w.-]+)?", version):
            raise ValueError(f"Expected an exact Harness version in the release matrix, got {version!r}")
        print(f"Running the headless release check with DeepSeek Harness {version}", flush=True)
        with TemporaryDirectory(prefix="arena-headless-") as prefix:
            Path(prefix, "package.json").write_text('{"private":true}\n', encoding="utf-8")
            # The Desktop bundle can include prerelease dependencies unavailable on npm.
            if bundled_runtime is not None:
                pins = ["--legacy-peer-deps"]
            else:
                pins = [f"{name}@{version}" for name in harness_packages]
            subprocess.run([npm, "install", "--no-audit", "--no-fund", "--prefer-offline",
                            *pins, str(package)], cwd=prefix, check=True)
            if bundled_runtime is not None:
                runtime_modules = bundled_runtime / "node_modules"
                target_modules = Path(prefix) / "node_modules"
                shutil.copytree(runtime_modules / "@deepseek-ai", target_modules / "@deepseek-ai", dirs_exist_ok=True)
                for module in runtime_modules.iterdir():
                    target = target_modules / module.name
                    if module.name.startswith(".") or target.exists():
                        continue
                    if module.is_dir():
                        shutil.copytree(module, target)
                    else:
                        shutil.copyfile(module, target)
            for name in harness_packages:
                installed = Path(prefix, "node_modules", name, "package.json")
                actual = json.loads(installed.read_text(encoding="utf-8"))["version"]
                if actual != version:
                    raise ValueError(f"Expected {name} {version} for headless tests, found {actual}")
            environment = {**os.environ, "ARENA_DSH_PREFIX": prefix}
            subprocess.run([sys.executable, str(ROOT / "test_headless_harness.py"), "--release-check"],
                           cwd=prefix, env=environment, check=True)
            if version == "0.2.3-alpha.3":
                subprocess.run(["node", "--test", str(ROOT / "desktop-plugin/test/alpha3-tools.test.mjs")],
                               cwd=prefix, env={**environment, "ARENA_DSH_ALPHA3_PREFIX": prefix}, check=True)


def stage_python(plugin, archive):
    """Verify the official archive before extracting its runtime, extensions and license."""
    if archive is None:
        archive = plugin.parent / "python-embed.zip"
        with urlopen(PYTHON_URL, timeout=60) as response, archive.open("wb") as downloaded:
            shutil.copyfileobj(response, downloaded)
    with archive.open("rb") as source:
        if hashlib.sha256(source.read()).hexdigest() != PYTHON_SHA256:
            raise ValueError(f"CPython embeddable ZIP failed SHA-256 verification: {archive}")
        with zipfile.ZipFile(source) as runtime:
            directory = plugin / "windows-python"
            runtime.extractall(directory)
    # Embeddable CPython ignores PYTHONPATH and the working directory. Add only
    # our package directory, keeping the upstream stdlib paths and isolation.
    with (directory / "python314._pth").open("a", encoding="ascii", newline="\r\n") as paths:
        paths.write("\n..\n")


def compile_setup(archive, exe):
    """Compile the per-user GUI with the verified distribution as its manifest resource."""
    framework = Path(os.environ.get("SystemRoot", "C:/Windows")) / "Microsoft.NET/Framework64/v4.0.30319"
    compiler = framework / "csc.exe"
    if not compiler.is_file():
        raise FileNotFoundError(f"The 64-bit .NET Framework C# compiler is required: {compiler}")
    documentation = exe.with_suffix(".xml")
    references = ("System.Windows.Forms", "System.Drawing", "System.IO.Compression",
                  "System.IO.Compression.FileSystem", "System.Web.Extensions")
    subprocess.run([str(compiler), "/nologo", "/target:winexe", "/platform:x64", "/optimize+", "/warnaserror+",
                    "/codepage:65001", f"/out:{exe}", f"/doc:{documentation}", f"/resource:{archive},bridge.zip",
                    *(f"/reference:{name}.dll" for name in references),
                    *map(str, sorted((ROOT / "windows-setup").glob("*.cs")))], check=True, cwd=framework)
    ET.parse(documentation)


def publish_release(archive, setup, output):
    """Replace the verified pair, restoring the previous ZIP if the installer is locked."""
    previous = archive.parent / "previous.zip"
    target = output / archive.name
    if target.exists():
        shutil.copyfile(target, previous)
    archive.replace(target)
    try:
        setup.replace(output / setup.name)
    except OSError:
        if previous.exists():
            previous.replace(target)
        else:
            target.unlink()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True, help="Release version without a leading v")
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    parser.add_argument("--python-embed", type=Path, help="Use a locally cached, SHA-256-verified CPython ZIP")
    parser.add_argument("--harness-runtime", type=Path, help="Use the extracted dsh directory from the official Desktop app.asar")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", args.version):
        parser.error("Expected a version like 0.1.0")
    npm = shutil.which("npm.cmd") or shutil.which("npm")
    if not npm:
        parser.error("npm must be on PATH to pack the Desktop plugin")
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    filename = f"arena-harness-bridge-v{args.version}-windows.zip"

    with TemporaryDirectory(dir=output) as scratch:
        stage = Path(scratch)
        plugin = stage / "desktop-plugin"
        plugin.mkdir()
        for name in PLUGIN_FILES:
            shutil.copyfile(ROOT / "desktop-plugin" / name, plugin / name)
        shutil.copyfile(ROOT / "LICENSE", plugin / "LICENSE")
        companion = plugin / "arena_terminal"
        companion.mkdir()
        for source in (ROOT / "arena_terminal").glob("*.py"):
            shutil.copyfile(source, companion / source.name)
        stage_python(plugin, args.python_embed)

        result = subprocess.run(
            [npm, "pack", ".", "--ignore-scripts", "--json", "--pack-destination", str(stage)],
            cwd=plugin, check=True, capture_output=True, text=True, encoding="utf-8",
        )
        package = stage / json.loads(result.stdout)[0]["filename"]
        sources = {name: ROOT / name for name in ("INSTALL.md", "INSTALL.en.md", "LICENSE")}
        sources[package.name] = package
        sources.update({
            "browser-extension/" + name: ROOT / "browser-extension" / name
            for name in EXTENSION_FILES
        })
        temporary_zip = stage / filename
        with zipfile.ZipFile(temporary_zip, mode="w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, source in sorted(sources.items()):
                entry = zipfile.ZipInfo(name)
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, source.read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
        check_headless_release(npm, package, json.loads((plugin / "package.json").read_text(encoding="utf-8")), args.harness_runtime)
        setup = stage / SETUP_NAME
        compile_setup(temporary_zip, setup)
        publish_release(temporary_zip, setup, output)
    print(output / SETUP_NAME)
    print(output / filename)


if __name__ == "__main__":
    main()
