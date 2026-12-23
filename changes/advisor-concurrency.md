---
type: changed
---

- **AWS Advisor scans without network bursts:** an analysis reads 4 sources at a time, and each source reads its details 5 at a time, instead of sending everything at once (up to ~260 requests together). A scan can take a few seconds longer; the checks and their results are the same.

<!-- es -->

- **Análisis del AWS Advisor sin ráfagas de red:** un análisis lee 4 fuentes a la vez, y cada fuente lee sus detalles de 5 en 5, en vez de enviarlo todo junto (hasta ~260 peticiones a la vez). Un análisis puede tardar unos segundos más; las comprobaciones y sus resultados son los mismos.
