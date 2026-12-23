---
type: fixed
---

- **Less work while KUA is idle:** a KUA Application the account service refuses to sync is no longer sent again every 2 minutes. It waits 2, 4, 8 minutes and so on, up to an hour, and the sync window shows the error and when it will try again. A gcloud that does not answer is no longer started again on every Google Cloud read: its failure is remembered for 2 minutes, and Refresh tries again at once. The team sync runs a minute after the application sync instead of at the same time.

<!-- es -->

- **Menos trabajo con KUA en reposo:** una KUA Application que el servicio de cuentas se niega a sincronizar ya no se vuelve a enviar cada 2 minutos. Espera 2, 4, 8 minutos y así sucesivamente, hasta una hora, y la ventana de sincronización muestra el error y cuándo se volverá a intentar. Un gcloud que no responde ya no se vuelve a lanzar en cada lectura de Google Cloud: su fallo se recuerda durante 2 minutos, y Actualizar lo vuelve a intentar de inmediato. La sincronización del equipo corre un minuto después de la de aplicaciones, no al mismo tiempo.
