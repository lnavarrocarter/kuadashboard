---
type: fixed
---

- **SQL Server undo and TLS (#627):** undoing a change gives back `decimal`, `money`, `datetime2`, `time` and `datetimeoffset` values digit by digit, with their offset, and writes only the columns that changed; it now also works on tables with a `rowversion` column or an empty binary one. **Verify CA only** no longer checks the host name, so servers reached by address, such as Cloud SQL, connect; a certificate from another CA is refused before the sign-in.

<!-- es -->

- **Deshacer y TLS en SQL Server (#627):** deshacer un cambio devuelve los valores `decimal`, `money`, `datetime2`, `time` y `datetimeoffset` dígito por dígito, con su zona, y escribe solo las columnas que cambiaron; ahora también funciona en tablas con una columna `rowversion` o una binaria vacía. **Verificar solo la CA** ya no revisa el nombre del host, así se conectan los servidores a los que se llega por dirección, como Cloud SQL; un certificado de otra CA se rechaza antes de iniciar sesión.
