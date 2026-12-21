#  RawTorrent Engine

**RawTorrent** is a premium, high-performance desktop torrent client. It combines a lightning-fast **C# .NET Engine** with a modern, sleek **Electron** frontend to deliver a truly state-of-the-art downloading experience.

##  Key Features

- **Premium UI**: A stunning, modern interface built with Syne & DM Sans typography, featuring subtle micro-animations and a sleek light-mode design.
- **Asynchronous Architecture**: Decoupled backend and frontend ensures the UI never flickers or freezes, even during heavy file I/O or multi-gigabit downloads.
- **Context-Menu Management**: Clean, distraction-free layout using right-click context menus for advanced management (Stop, Resume, Open Folder, Delete with Data).
- **Seeding**: Optional, off by default. Shares finished torrents, and shows a graph of what you uploaded plus a history of who downloaded from you and which pieces they took. The history stays on your computer.
- **Run in Background**: Optional. Closing the window keeps downloads and seeding going from the tray.
- **Bufferbloat Control**: An optional switch that keeps games, calls and browsing responsive. While it is on, the engine watches your latency (by pinging `1.1.1.1`) and slows down as soon as downloads or seeding cause lag.
- **17 Themes**: Light, Dark, Nord, Dracula, Tokyo Night, Gruvbox and more, or follow the system. Text contrast is checked on every build.
- **Persistent Progress**: Remembers every download state using a lightweight CSV data store.
- **Self-Contained Setup**: Ships as a Windows installer and as Linux AppImage / `.deb` packages that include the .NET runtime—no external dependencies required.

##  Getting Started

### Installation

#### Windows
1. Download the latest **`RawTorrent-win-<version>.exe`** from the [Releases](https://github.com/Ruzin413/RawTorrentDesktop/releases) page.
2. Run the installer and follow the wizard.
3. Launch **RawTorrent** from your desktop and start downloading!

#### Linux (x64)
Download from the [Releases](https://github.com/Ruzin413/RawTorrentDesktop/releases) page:

- **Debian / Ubuntu (`.deb`)**:
  ```bash
  sudo apt install ./RawTorrent-linux-<version>-amd64.deb
  ```
  Then launch **RawTorrent** from your app menu, or run `rawtorrent`. The package registers RawTorrent as the handler for `magnet:` links and `.torrent` files.
- **Any distro (AppImage)**:
  ```bash
  chmod +x RawTorrent-linux-<version>-x86_64.AppImage
  ./RawTorrent-linux-<version>-x86_64.AppImage
  ```
  AppImages need FUSE 2 (`sudo apt install libfuse2t64` on Ubuntu 24.04+, `libfuse2` on older releases).

On Linux, app data (torrent list, progress, metadata cache, error log) is stored in `~/.local/share/RawTorrent`. The engine's console log is at `~/.config/rawtorrent-electron/logs/backend.log`.

### Development Setup
To run the project in development mode:
1. **Clone the repo**:
   ```bash
   git clone https://github.com/Ruzin413/RawTorrentDesktop.git
   ```
2. **Install dependencies**:
   ```bash
   npm install
   ```
3. **Launch the app**:
   ```bash
   npm run dev
   ```

### Building the Installers
Building needs the [.NET 10 SDK](https://dotnet.microsoft.com/download) and Node.js. Every build publishes the .NET backend as a self-contained single file, then packages it with Electron into `dist-installer/`.

| Target | Command | Run on | Output |
|---|---|---|---|
| Windows installer | `npm run build:win` | Windows | `RawTorrent-win-<version>.exe` |
| Linux AppImage + `.deb` | `npm run build:linux` | Linux | `RawTorrent-linux-<version>-x86_64.AppImage`, `RawTorrent-linux-<version>-amd64.deb` |
| Linux, from Windows | `npm run build:linux:wsl` | Windows with WSL | Same as above, copied back to `dist-installer/` |

AppImage and `.deb` packages can't be built natively on Windows, so `build:linux:wsl` syncs the project into a WSL distro (default `Ubuntu-24.04`, which needs `node`, `dotnet` and `rsync`), builds it there, and copies the packages back.

### CI/CD
The GitHub Actions pipeline (`.github/workflows/ci-cd.yml`) runs on every pull request and every push to `main` (except pushes that only change Markdown files). It checks the code, builds the .NET backend, and packages the Windows installer plus the Linux AppImage and `.deb`. The installers are attached to each run as downloadable artifacts.

Every push to `main` also publishes a GitHub Release with the installers. The version goes up by itself: the pipeline takes the latest `vX.Y.Z` tag and raises the last number (`v1.0.0` → `v1.0.1`). The new version is recorded as a git tag, not written back to `package.json`.

- **Minor or major release**: set a higher `version` in `package.json` (e.g. `1.1.0`) and push; that version is used as is.
- **Pre-release**: push a tag with a suffix, e.g. `git tag v1.1.0-beta.1 && git push origin v1.1.0-beta.1`.

You can also start the pipeline by hand from the Actions tab (**CI/CD** → Run workflow); that never publishes a release.

##  Tech Stack

- **Frontend**: Electron, Vanilla JavaScript, CSS3 (Modern Typography & Grid).
- **Backend**: ASP.NET Core (C# .NET 10.0), hosted locally at `localhost:5000`.
- **Packaging**: Electron Builder (NSIS for Windows; AppImage and deb for Linux).
- **Data Persistence**: CSV-based storage for minimal overhead.

##  Author

**Rujin Manandhar**
-  [rzmdr413@gmail.com](mailto:rzmdr413@gmail.com)
-  [GitHub](https://github.com/Ruzin413)
-  [LinkedIn](https://www.linkedin.com/in/ruzin-mdr-393bb9380/)
- 📍 Kathmandu, Nepal

##  License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
