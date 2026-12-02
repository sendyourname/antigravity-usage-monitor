#!/usr/bin/env python3
"""Packages the extension directory into a standard VS Code .vsix archive."""
import json
import os
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PKG = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))

NAME = PKG["name"]
PUBLISHER = PKG["publisher"]
VERSION = PKG["version"]
DISPLAY_NAME = PKG["displayName"]
DESCRIPTION = PKG["description"]
ENGINE = PKG["engines"]["vscode"]

OUT_VSIX = ROOT / f"{NAME}-{VERSION}.vsix"

CONTENT_TYPES = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".css" ContentType="text/css"/>
  <Default Extension=".svg" ContentType="image/svg+xml"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
"""

VSIX_MANIFEST = f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{NAME}" Version="{VERSION}" Publisher="{PUBLISHER}"/>
    <DisplayName>{DISPLAY_NAME}</DisplayName>
    <Description xml:space="preserve">{DESCRIPTION}</Description>
    <Tags></Tags>
    <Categories>Other,SCM Providers</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{ENGINE}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace"/>
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
  </Assets>
</PackageManifest>
"""

INCLUDE_FILES = [
    "package.json",
    "README.md",
    "extension.js",
    "lib/telemetry.js",
    "lib/git.js",
    "media/icon.svg",
    "media/webview.css",
    "media/webview.js",
]

with zipfile.ZipFile(OUT_VSIX, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", CONTENT_TYPES)
    zf.writestr("extension.vsixmanifest", VSIX_MANIFEST)
    for rel in INCLUDE_FILES:
        src = ROOT / rel
        zf.write(src, arcname=f"extension/{rel}")

print(f"Built VSIX -> {OUT_VSIX} ({OUT_VSIX.stat().st_size} bytes)")
