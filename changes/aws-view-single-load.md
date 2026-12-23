---
type: fixed
---

- **The AWS view reads each tab once when it opens:** opening a service loaded its list and its 24-hour activity twice, so billed CloudWatch metrics (GetMetricData) were also read twice. A tab or activity already loading is now shared by whoever asks for it meanwhile. The Google Cloud view does the same.

<!-- es -->

- **La vista de AWS lee cada pestaña una sola vez al abrirse:** al abrir un servicio, su lista y su actividad de 24 horas se cargaban dos veces, así que las métricas de CloudWatch que se cobran (GetMetricData) también se leían dos veces. Ahora, una pestaña o una actividad que ya se está cargando se comparte con quien la pida mientras tanto. La vista de Google Cloud hace lo mismo.
