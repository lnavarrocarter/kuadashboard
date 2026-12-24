---
type: changed
---

- **Quitting asks before discarding data-viewer changes (#565):** in the desktop app, quitting KUA while a data viewer has unsaved rows (from the menu, the tray, installing an update, or closing the window when it does not go to the tray) now asks first, in the app's language. **Stay** keeps KUA and its backend running; **Quit and discard** quits. Without pending changes nothing is asked, and hiding the window to the tray never asks.

<!-- es -->

- **Salir pregunta antes de descartar los cambios del visor de datos (#565):** en la app de escritorio, salir de KUA mientras un visor de datos tiene filas sin guardar (desde el menú, la bandeja, al instalar una actualización o al cerrar la ventana cuando no va a la bandeja) ahora pregunta antes, en el idioma de la app. **Quedarme** mantiene KUA y su backend funcionando; **Salir y descartar** sale. Sin cambios pendientes no pregunta nada, y ocultar la ventana en la bandeja nunca pregunta.
