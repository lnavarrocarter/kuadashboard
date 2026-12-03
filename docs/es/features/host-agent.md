---
title: Agente de host, trazas y dependencias
description: Instala el agente de host de KUA en Linux o Windows, enrólalo, activa las integraciones de Docker, NGINX, IIS y bases de datos, traza aplicaciones Java, Python, Node.js y del navegador, y lee el mapa de dependencias en KUApps.
---

# Agente de host, trazas y dependencias

Desde KUA 2.1, `kua-host` —un agente nativo pequeño para Linux y Windows— envía métricas de host, procesos y servicios al KUA de tu computador (o a un KUA remoto por TLS). También reenvía las trazas OpenTelemetry de tus aplicaciones, que KUA dibuja sobre Architecture y convierte en un mapa de dependencias en KUApps.

No se instala ni se recolecta nada hasta que enrolas un agente, y cada integración está apagada hasta que la activas.

## 1. Descargar

Cada release adjunta el agente junto a los instaladores de escritorio, con su SHA-256 en `SHA256SUMS.txt`:

| Archivo | Para |
|---|---|
| `kua-host-<versión>-linux-amd64.tar.gz` | Linux x86_64 (systemd) |
| `kua-host-<versión>-linux-arm64.tar.gz` | Linux ARM64 (systemd) |
| `kua-host-<versión>-windows-amd64.zip` | Windows x64 (servicio) |

Cada archivo trae el binario y su propio `.sha256`, el instalador (`install-linux.sh` con `kua-host.service`, o `install-windows.ps1`), `config.example.json`, la licencia y los avisos de terceros.

## 2. Enrolar

1. En KUA abre **Agentes** → **Agregar un agente** → **Generar token de enrolamiento**. El token solo se muestra ahí, sirve una vez y vence en 5 minutos.
2. En el host, descomprime el archivo y copia `config.example.json` a `config.json`. Para un agente en el mismo computador que KUA, deja `endpoint` como `http://127.0.0.1:7190/api/observability/otlp`; ponle un `name` al agente.
3. Guarda el token en un archivo que solo tú puedas leer (pégalo y presiona Ctrl-D) y enrola:

```sh
chmod 600 config.json
(umask 077; cat > kua-enroll-token)
./kua-host enroll -config "$PWD/config.json" -state-dir "$PWD/state" -token-file "$PWD/kua-enroll-token"
rm kua-enroll-token
```

El agente aparece en **Agentes** apenas envía datos. Su identidad es un ID de host aleatorio; nunca se recolectan números de serie, IDs de máquina ni el nombre del host. Para probarlo sin instalar un servicio, ejecuta `./kua-host run -config "$PWD/config.json" -state-dir "$PWD/state"`.

Un host **remoto** (otra máquina de tu red) necesita el listener TLS de KUA para agentes (`KUA_OTLP_TLS_*`): ver [Gateway OTLP local](/architecture/otlp-local-gateway#native-linux-and-windows-host-agent-preview).

## 3. Instalar el servicio

**Linux (Arch/Omarchy, Debian/Ubuntu con systemd):**

```sh
sudo sh install-linux.sh install "$PWD/kua-host" "$(cut -d' ' -f1 kua-host.sha256)" "$PWD/config.json" "$PWD/state"
```

Crea una cuenta `kua-host` sin shell de login y una unidad endurecida limitada a 128 MiB de memoria y al 10 % de un núcleo. `sudo sh install-linux.sh upgrade <binario-nuevo> <sha256>` lo actualiza conservando su identidad; `uninstall` quita el servicio, su cuenta y sus archivos.

**Windows (PowerShell como administrador):**

```powershell
.\install-windows.ps1 -Action Install -Binary "$PWD\kua-host.exe" -Sha256 (Get-Content .\kua-host.exe.sha256).Split(' ')[0] -Config "$PWD\config.json" -EnrolledState "$PWD\state"
```

Corre como LocalService dentro de un Job Object con los mismos límites, arranca solo y se reinicia ante una falla. Los binarios de Windows son vistas previas sin firmar.

**Revocar** un agente en **Agentes** hace que deje de enviar; el servicio se detiene y no vuelve a arrancar.

## 4. Integraciones

Actívalas en `config.json` dentro de `integrations`. Cada una informa su estado en **Agentes** —recolectando, falta permiso, inalcanzable, mal configurada— con el comando o el grant que lo resuelve.

| Integración | Necesita |
|---|---|
| Docker | `sudo sh install-linux.sh grant-docker` (agrega el servicio al grupo `docker`) |
| NGINX | `stub_status` en una URL local (`statusUrl`) |
| IIS | Windows; el instalador agrega LocalService a Performance Monitor Users |
| PostgreSQL | un rol de solo lectura con `pg_monitor`, por socket local o con un archivo de contraseña protegido |
| MySQL / MariaDB | un usuario que pueda entrar por el socket local o con un archivo de contraseña protegido; para ver réplicas, `REPLICATION CLIENT` (MySQL) o `SLAVE MONITOR` (MariaDB) |

`kua-host check-db -config "$PWD/config.json"` prueba cada base e indica el `GRANT` exacto que le falta. Las integraciones de bases de datos nunca leen el texto ni los valores de las consultas.

## 5. Trazas de aplicaciones

`kua-host` reenvía las trazas OpenTelemetry de tus aplicaciones en el mismo host (relay local en `127.0.0.1:4318`). Activa `integrations.otlpRelay` en `config.json` y deja que el agente configure cada aplicación:

```sh
kua-host instrument java   -service orders-api -unit orders-api.service
kua-host instrument python -service billing    -unit billing.service
kua-host instrument node   -service web-api    -unit web-api.service [-sample 0.2]
```

Sin `-apply -yes` solo imprime los pasos (paquetes a instalar y variables de entorno). Con `-apply -yes` escribe un drop-in de systemd y **nunca reinicia** la aplicación: reiníciala tú. `kua-host instrument remove -unit <unidad> -yes` la restaura.

Para un frontend web, `otlpRelay.browser` acepta spans del propio frontend de tu aplicación en `POST /browser/v1/traces`, limitado a los nombres de servicio que indiques y por tasa y tamaño; ver la [página de arquitectura](/architecture/otlp-local-gateway#node-js-services-and-browsers-end-to-end-traces) para los proxies de NGINX y Node.js.

Así una traza sigue una solicitud desde el navegador por tus servicios hasta PostgreSQL, MySQL o RabbitMQ, y KUA la dibuja sobre **Architecture**: los balanceadores y colas sin spans aparecen como evidencia de inventario y los tramos que nada trazó quedan parciales.

## 6. Dependencias en KUApps

Abre una KUA Application → **Dependencias**:

- **Fuentes de trazas:** elige los agentes cuyas trazas cuentan para esta aplicación. Los agentes de otro equipo nunca se mezclan.
- Cada relación muestra su origen (spans observados, inventario o inferencia), primera y última observación, trazas y errores, trazas de ejemplo y su **confianza** con los factores que la explican.
- **Confirma**, **descarta** o **corrige** una relación. Las decisiones nunca cambian lo observado; una relación descartada que las trazas vuelven a mostrar se marca como conflicto.
- Las llamadas a bases de datos se enlazan con RDS/Aurora, Cloud SQL, EC2, Compute Engine y Proxmox por dirección; si la VM tiene `kua-host` con una integración de base de datos, la relación nombra la base ("PostgreSQL :5432 (orders) en db-vm").

Las relaciones quedan sin datos recientes a los 7 días sin trazas y desaparecen a los 30.
