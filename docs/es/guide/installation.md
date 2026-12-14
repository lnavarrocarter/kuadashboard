---
description: "Instala KUA en Windows, macOS o Linux, o ejecútalo desde el código con Node.js 20: requisitos del sistema y configuración."
---

# Instalación

## Requisitos del Sistema

| Componente | Mínimo | Recomendado |
|------------|--------|-------------|
| Node.js    | 20.x   | 20.x+       |
| SO         | Windows 10, macOS 12, Ubuntu 20.04 | Latest |
| RAM        | 512 MB | 1 GB+       |
| kubectl    | 1.24+  | Latest      |

## Instalar desde el Código Fuente

### 1. Clonar el Repositorio

```bash
git clone https://github.com/lnavarrocarter/kuadashboard.git
cd kuadashboard
```

### 2. Instalar Dependencias

```bash
# Dependencias raíz (backend + Electron)
npm install

# Dependencias frontend
cd frontend && npm install && cd ..
```

### 3. Compilar el Frontend

```bash
npm run build:frontend
```

Esto compila el frontend Vue 3 y genera la salida en el directorio `public/`, donde el servidor Express lo sirve como archivos estáticos.

### 4. Iniciar el Servidor

```bash
npm start
# o con un puerto personalizado:
PORT=8080 npm start
```

## Instalar como App de Escritorio

Descarga el instalador más reciente para tu plataforma desde la página de [Descargas](/es/download), o desde [GitHub Releases](https://github.com/lnavarrocarter/kuadashboard/releases):

| Plataforma | Formato | Archivo |
|------------|---------|---------|
| Windows    | Instalador | `KuaDashboard-Setup-x.x.x.exe` |
| macOS      | DMG | `KuaDashboard-x.x.x.dmg` |
| Linux      | AppImage | `KuaDashboard-x.x.x.AppImage` |
| Linux      | Debian/Ubuntu | `kuadashboard_x.x.x_amd64.deb` |
| Linux      | Arch Linux | `kuadashboard-x.x.x.pacman` |

### Modelo de confianza en Windows y macOS

Los builds de escritorio admiten firma de código (Windows y macOS) y notarización (macOS), pero los releases compilados sin las credenciales necesarias no están firmados. El release macOS 2.1.1 no está firmado ni notarizado, por lo que Gatekeeper puede bloquear la primera apertura.

Para ver el proceso completo de generacion/exportacion de certificados y configuracion de secrets en CI, revisa [Firma de Codigo y Notarizacion](/es/guide/code-signing).

### macOS: "KuaDashboard está dañado" {#macos-quarantine}

macOS puede mostrar **"KuaDashboard está dañado y no puede abrirse. Deberías moverlo al basurero"**, o indicar que no se puede verificar el desarrollador. En un release sin firma, esto puede deberse a la marca de cuarentena aplicada a las descargas del navegador; no significa necesariamente que la descarga esté corrupta.

::: warning Solo para una descarga verificada y de confianza
Descarga únicamente desde los [releases oficiales](https://github.com/lnavarrocarter/kuadashboard/releases). Antes de omitir la advertencia, compara el DMG descargado con `SHA256SUMS.txt` del **mismo release**. Si el checksum no coincide, o macOS informa malware o que la app dañará tu computador, detente: no uses los comandos siguientes.
:::

1. Descarga el DMG para tu Mac: `KuaDashboard-<version>-arm64.dmg` para Apple Silicon, o `KuaDashboard-<version>.dmg` para Intel. Verifica su checksum en Terminal, reemplazando el nombre de ejemplo por el archivo descargado:

   ```bash
   shasum -a 256 "$HOME/Downloads/KuaDashboard-2.1.1-arm64.dmg"
   ```

   Compara el hash con la entrada de ese archivo en `SHA256SUMS.txt`.

2. Abre el DMG y arrastra **KuaDashboard.app** a **Aplicaciones**. Abre la copia instalada, no la que está dentro del DMG. Si macOS ofrece **Configuración del Sistema → Privacidad y seguridad → Abrir de todos modos** después de bloquearla, úsalo solo tras la verificación anterior.

3. Si la advertencia de cuarentena sigue impidiendo abrir la app verificada, cierra KuaDashboard y ejecuta:

   ```bash
   xattr -dr com.apple.quarantine "/Applications/KuaDashboard.app"
   open "/Applications/KuaDashboard.app"
   ```

   Esto elimina únicamente el atributo de cuarentena de KuaDashboard y sus archivos internos. **No** desactiva Gatekeeper globalmente, firma ni notariza la app, ni repara una descarga corrupta. Nunca apliques el comando a todo `/Applications`, a tu carpeta personal ni al DMG descargado.

Una actualización sin firma o una reinstalación puede requerir repetir estos pasos. Si la app sigue sin abrir, vuelve a descargarla del release oficial y verifica su checksum en lugar de desactivar las protecciones de macOS.

### Linux — AppImage

```bash
chmod +x KuaDashboard-x.x.x.AppImage
./KuaDashboard-x.x.x.AppImage
```

### Linux — Debian / Ubuntu

```bash
sudo dpkg -i kuadashboard_x.x.x_amd64.deb
sudo apt-get install -f   # corregir dependencias si es necesario
```

### Linux — Arch Linux

```bash
sudo pacman -U ./kuadashboard-x.x.x.pacman
```

## Configuración de Kubeconfig

KuaDashboard lee tu kubeconfig desde las ubicaciones estándar:

1. Variable de entorno `KUBECONFIG` (soporta múltiples rutas)
2. `~/.kube/config` (por defecto)
3. Configs importados vía UI (guardados en `~/.kube/kuadashboard_merged.yaml`)

::: tip
Puedes importar archivos kubeconfig adicionales directamente desde la UI usando el botón **+** en el encabezado.
:::
