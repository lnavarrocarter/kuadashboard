---
type: added
---

- **GitHub tab in KUApps:** an application that syncs with GitHub shows its deploys by environment, workflows with their success rate and duration, open and merged pull requests with checks and reviews, code scanning alerts, test coverage and who took part, for the last week, or up to 30 days chosen in the application's settings. GitHub is read one week at a time and everything read is kept in a local history (`github-history.sqlite3`), which is never deleted, synced or exported. Coverage is read from what Codecov, Coveralls or a coverage check publishes; what a repository does not publish is shown as missing, never as zero.

<!-- es -->

- **Pestaña GitHub en KUApps:** una aplicación que se sincroniza con GitHub muestra sus deploys por ambiente, los workflows con su tasa de éxito y duración, los pull requests abiertos y fusionados con checks y revisiones, las alertas de code scanning, la cobertura de tests y quién participó, en la última semana, o hasta 30 días elegidos en los ajustes de la aplicación. GitHub se lee de a una semana y todo lo leído queda en un historial local (`github-history.sqlite3`), que nunca se borra, sincroniza ni exporta. La cobertura se lee de lo que publica Codecov, Coveralls o un check de coverage; lo que un repositorio no publica aparece como ausente, nunca como cero.
