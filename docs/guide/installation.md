---
description: "Install KUA on Windows, macOS or Linux, or run it from source with Node.js 20: system requirements, cloud provider setup and environment variables."
---

# Installation

## System Requirements

| Component | Minimum | Recommended |
|-----------|---------|-------------|
| Node.js   | 20.x    | 20.x+       |
| OS        | Windows 10, macOS 12, Ubuntu 20.04 | Latest |
| RAM       | 512 MB  | 1 GB+       |
| kubectl   | 1.24+   | Latest      |

## Install from Source

### 1. Clone the Repository

```bash
git clone https://github.com/lnavarrocarter/kuadashboard.git
cd kuadashboard
```

### 2. Install Dependencies

```bash
# Root dependencies (backend + Electron)
npm install

# Frontend dependencies
cd frontend && npm install && cd ..
```

### 3. Build the Frontend

```bash
npm run build:frontend
```

This compiles the Vue 3 frontend and outputs it to the `public/` directory, where the Express server serves it as static files.

### 4. Start the Server

```bash
npm start
# or with a custom port:
PORT=8080 npm start
```

## Install as Desktop App

Download the latest installer for your platform from the [Downloads](/download) page, or from [GitHub Releases](https://github.com/lnavarrocarter/kuadashboard/releases):

| Platform | Format | File |
|----------|--------|------|
| Windows  | Installer | `KuaDashboard-Setup-x.x.x.exe` |
| macOS    | DMG | `KuaDashboard-x.x.x.dmg` |
| Linux    | AppImage | `KuaDashboard-x.x.x.AppImage` |
| Linux    | Debian/Ubuntu | `kuadashboard_x.x.x_amd64.deb` |
| Linux    | Arch Linux | `kuadashboard-x.x.x.pacman` |

### Windows and macOS trust model

Desktop builds support code-signing (Windows and macOS) and notarization (macOS), but releases built without the required signing credentials are unsigned. The macOS 2.2.0 release is unsigned and not notarized, so Gatekeeper may block its first launch.

For complete setup, certificate export, and CI secret configuration, see [Code Signing and Notarization](/guide/code-signing).

### macOS: "KuaDashboard is damaged" {#macos-quarantine}

macOS may report **"KuaDashboard is damaged and can't be opened. You should move it to the Trash"**, or that the developer cannot be verified. For an unsigned release, this can be caused by the quarantine flag attached to browser downloads; it does not necessarily mean the download is corrupted.

::: warning Only for a verified, trusted download
Download only from the [official releases](https://github.com/lnavarrocarter/kuadashboard/releases). Before bypassing the warning, check the downloaded DMG against `SHA256SUMS.txt` from the **same release**. If the checksum differs, or macOS reports malware or that the app will damage your computer, stop: do not use the commands below.
:::

1. Download the DMG for your Mac: `KuaDashboard-<version>-arm64.dmg` for Apple Silicon, or `KuaDashboard-<version>.dmg` for Intel. Verify its checksum in Terminal, replacing the example filename with the one you downloaded:

   ```bash
   shasum -a 256 "$HOME/Downloads/KuaDashboard-2.2.0-arm64.dmg"
   ```

   Compare the hash with the entry for that filename in `SHA256SUMS.txt`.

2. Open the DMG and drag **KuaDashboard.app** into **Applications**. Open the installed copy, not the copy inside the DMG. If macOS offers **System Settings → Privacy & Security → Open Anyway** after a blocked launch, use it only after the verification above.

3. If the quarantine warning still prevents opening the verified app, close KuaDashboard and run:

   ```bash
   xattr -dr com.apple.quarantine "/Applications/KuaDashboard.app"
   open "/Applications/KuaDashboard.app"
   ```

   This removes only the quarantine attribute from KuaDashboard and its bundled files. It does **not** disable Gatekeeper globally, sign or notarize the app, or repair a corrupted download. Never apply this command to all of `/Applications`, your home folder or the downloaded DMG.

A later unsigned update or reinstall may need the same steps. If the app still fails to open, download it again from the official release and recheck its checksum rather than disabling macOS protections.

### Linux — AppImage

```bash
chmod +x KuaDashboard-x.x.x.AppImage
./KuaDashboard-x.x.x.AppImage
```

### Linux — Debian / Ubuntu

```bash
sudo dpkg -i kuadashboard_x.x.x_amd64.deb
sudo apt-get install -f   # fix dependencies if needed
```

### Linux — Arch Linux

```bash
sudo pacman -U ./kuadashboard-x.x.x.pacman
```

## Kubeconfig Setup

KuaDashboard reads your kubeconfig from the standard locations:

1. `KUBECONFIG` environment variable (supports multiple paths)
2. `~/.kube/config` (default)
3. Imported configs via the UI (stored in `~/.kube/kuadashboard_merged.yaml`)

::: tip
You can import additional kubeconfig files directly from the UI using the **+** button in the header.
:::

## Cloud Provider Setup

### AWS
Configure AWS credentials using any standard method:
- `~/.aws/credentials` and `~/.aws/config`
- Environment variables (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`)
- Stored profiles via the Env Manager

### GCP
- Install `gcloud` CLI and run `gcloud auth application-default login`
- Or use stored service account keys via the Env Manager

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port |
| `KUBECONFIG` | `~/.kube/config` | Kubeconfig path(s) |
| `KUADASHBOARD_STORE` | `env` | Credential store (`env` or `keytar`) |
