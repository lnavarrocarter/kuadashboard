---
title: "IA en AWS: inventario de SageMaker, permisos y costo por hora"
description: "Usa KUA para ver los endpoints, notebooks, apps de Studio, trabajos y modelos de SageMaker AI de una región, en solo lectura, con una política IAM mínima y una estimación desde la lista pública de precios de AWS."
---

# IA en AWS: SageMaker

La pestaña **SageMaker AI**, en el grupo de IA de AWS, muestra lo que tiene una región y lo que está en servicio ahora. Es de solo lectura.

::: warning Versión de desarrollo
La pestaña, la consulta de precios, los chequeos del Advisor y las métricas de los endpoints no son parte de KUA 2.2.3. Estarán disponibles cuando sus cambios se integren y se publiquen; el [changelog](/es/changelog) dice en qué versión. Hasta entonces, esta página describe la versión de desarrollo.
:::

## Antes de empezar

1. Agrega un perfil de AWS: mira [Configurar credenciales](/es/guide/credentials#aws).
2. Da a su identidad los [permisos de lectura](#permisos-iam-minimos) de más abajo.
3. Selecciona el perfil y abre **SageMaker AI** en el grupo de IA. KUA lee la región del perfil; para ver otra región, usa un perfil de esa región.

## Qué muestra

| Grupo | Recursos | Conviene saber |
|---|---|---|
| **Inferencia** | Endpoints y componentes de inferencia | **Detalles** abre la configuración, las variantes, sus políticas de escalado y la inferencia asíncrona |
| **Notebooks y Studio** | Instancias de notebook, apps, espacios y dominios de Studio | Lo que está en servicio va primero |
| **Trabajos** | Entrenamiento, procesamiento y transformación por lotes | Solo los 100 más recientes de cada tipo |
| **Modelos** | Modelos y paquetes de modelos | Se listan con su versión y aprobación, sin detalles |

KUA no devuelve variables de entorno, hiperparámetros ni el texto de los motivos de fallo: solo dice que AWS informa un motivo de fallo.

### Ejemplo

Datos sintéticos: los nombres, montos y precios son inventados y no son precios de AWS.

| Nombre | Estado | Instancias | Costo por hora |
|---|---|---|---|
| `demo-chat` | InService | 2 × ml.g5.xlarge | US$2,00 |
| `demo-mixed` | InService | 1 × ml.g5.xlarge, Serverless | US$1,00 más una parte desconocida |
| `demo-new` | Updating | 1 × ml.g5.xlarge | Desconocido |

El total de este ejemplo es **Parte conocida del costo de cómputo: US$3,00 por hora**, marcado como incompleto.

## Cómo leer los estados

KUA distingue lo que no sabe de un cero.

| Ves | Significa |
|---|---|
| Un aviso de que no hay ninguno en la región | La lista se leyó y está vacía |
| **Desconocido**, o `?` en una cantidad | AWS no informó el valor, o no se pudo leer |
| **No leído** | El recurso supera el límite de detalles que lee KUA |
| Un grupo marcado como incompleto | Al menos una de sus listas o detalles no se pudo leer |
| Un aviso de lista cortada | En AWS hay más recursos que los que se muestran |
| **—** en la columna de costo | El notebook está detenido o la app de Studio está eliminada: no hay costo de cómputo que mostrar |

Una fecha de creación o de último cambio no es una fecha de encendido: AWS no informa desde cuándo algo está encendido.

## Actualización y límites

- KUA lee los detalles de los primeros 50 recursos de cada lista, y hasta 20 páginas de cada lista. Los trabajos se limitan a una página.
- La actualización automática lee esta pestaña como máximo cada 5 minutos, o con menos frecuencia si así lo dice **Ayuda → Opciones**. El botón de actualizar siempre vuelve a leer.
- Las llamadas `List*` y `Describe*` no tienen costo, pero comparten los límites de frecuencia de la API de la cuenta.

## Permisos IAM mínimos

Estas son las 22 acciones que usa la pestaña, todas `List*` o `Describe*`. Guarda la política como `kua-sagemaker-read.json`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "KuaSageMakerRead",
      "Effect": "Allow",
      "Action": [
        "sagemaker:DescribeApp",
        "sagemaker:DescribeDomain",
        "sagemaker:DescribeEndpoint",
        "sagemaker:DescribeEndpointConfig",
        "sagemaker:DescribeInferenceComponent",
        "sagemaker:DescribeNotebookInstance",
        "sagemaker:DescribeProcessingJob",
        "sagemaker:DescribeTrainingJob",
        "sagemaker:DescribeTransformJob",
        "sagemaker:ListApps",
        "sagemaker:ListDomains",
        "sagemaker:ListEndpoints",
        "sagemaker:ListInferenceComponents",
        "sagemaker:ListModelPackages",
        "sagemaker:ListModels",
        "sagemaker:ListNotebookInstances",
        "sagemaker:ListProcessingJobs",
        "sagemaker:ListSpaces",
        "sagemaker:ListTrainingJobs",
        "sagemaker:ListTransformJobs"
      ],
      "Resource": "*"
    },
    {
      "Sid": "KuaSageMakerScalingRead",
      "Effect": "Allow",
      "Action": [
        "application-autoscaling:DescribeScalableTargets",
        "application-autoscaling:DescribeScalingPolicies"
      ],
      "Resource": "*"
    }
  ]
}
```

Un administrador puede crearla y asociarla al rol del perfil. `111122223333` y `KuaReadOnly` son ejemplos:

```bash
aws iam create-policy \
  --policy-name KuaSageMakerRead \
  --policy-document file://kua-sagemaker-read.json

aws iam attach-role-policy \
  --role-name KuaReadOnly \
  --policy-arn arn:aws:iam::111122223333:policy/KuaSageMakerRead
```

La política usa `"Resource": "*"` porque abarca listas completas. Para limitar las acciones `Describe*` a algunos recursos, mira las [acciones y recursos de SageMaker](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonsagemaker.html) y los [de Application Auto Scaling](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsapplicationautoscaling.html).

Cuando al menos una lista carga, un permiso que falta oculta solo las secciones afectadas. Si fallan todas las listas, la pestaña completa muestra un error. **Solicitar acceso** prepara el mensaje y la política para enviar a tu administrador; KUA no cambia IAM.

## Costo por hora

**Consultar precios públicos** estima el costo de cómputo por hora de los endpoints, notebooks y apps de Studio en servicio.

- Solo se ejecuta al hacer clic, nunca con la actualización automática.
- KUA descarga la [lista pública de precios de AWS](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/using-the-aws-price-list-bulk-api-fetching-price-list-files-manually.html) de la región desde `pricing.us-east-1.amazonaws.com`. Solo envía la región, no usa credenciales y no tiene costo. No es Cost Explorer.
- KUA guarda los precios de una región 24 horas y muestra la fecha en que AWS los publicó. Al cambiar de perfil, se borran de la pestaña.

### Qué deja fuera

- **No incluye** trabajos, almacenamiento, tráfico, otros cargos ni tus descuentos. No es tu factura.
- **Las variantes serverless** dicen **Desconocido**: no tienen un precio por hora en servicio.
- **Los recursos que no están en servicio**, como un endpoint que se está actualizando, dicen **Desconocido**, salvo los notebooks detenidos y las apps eliminadas.
- **Los componentes de inferencia** no tienen costo propio: usan las instancias de su endpoint.
- **Apps de kernel de Studio Classic:** hasta cuatro del mismo usuario y tipo de instancia [pueden compartir una instancia](https://docs.aws.amazon.com/whitepapers/latest/sagemaker-studio-admin-best-practices/multiple-domains-and-shared-spaces.html), que [se cobra una sola vez](https://docs.aws.amazon.com/sagemaker/latest/dg/notebooks-usage-metering.html). KUA no puede saber cuáles la comparten, así que pone precio a una y las demás dicen **Desconocido**.
- KUA nunca usa el precio de otra región, de otro uso o de EC2 para completar lo que falta.

### Señales de costo para revisar

Son señales para investigar, no una prueba de que algo esté sin uso:

- Endpoints en servicio que no reconoces, o con más instancias de las que esperabas.
- Endpoints sin escalado automático configurado: su cantidad de instancias no sigue la demanda mediante Application Auto Scaling.
- Notebooks y apps de Studio en servicio. En las apps, compara con la última actividad del usuario; un proceso puede seguir en ejecución después de ella.
- Variantes shadow: tienen instancias propias, y la estimación las suma.

Para lo que AWS cobró realmente, usa los costos del [Resumen de AWS](./aws.md).

## Chequeos del Advisor

El Advisor de AWS revisa los recursos de SageMaker de la región: seguridad de notebooks y dominios, apps de Studio sin actividad reciente, endpoints con una sola instancia y sin escalado automático, y fallos repetidos de entrenamiento. Solo lee, con llamadas que no tienen costo, y no cambia nada. Los agentes de IA reciben los mismos hallazgos con la herramienta MCP `aws_advisor`.

El Advisor no revisa si un endpoint recibe invocaciones: para eso hacen falta métricas de CloudWatch, que se cobran, y KUA no las lee ahí sin un presupuesto que aceptes. Mira [Chequeos de SageMaker AI](./advisor.md#chequeos-de-sagemaker-ai).

## Métricas de endpoints en una aplicación

Puedes agregar un endpoint a una aplicación en KUApps y recolectar las invocaciones, los errores, la latencia y el uso de CPU, memoria y GPU de cada variante de producción.

- **Primero aceptas el costo.** CloudWatch cobra por cada métrica que se pide. **Detalles** muestra la estimación, y KUA agrega las métricas solo cuando la aceptas para esa aplicación, ese endpoint y esas variantes. Agregar el endpoint no lee métricas.
- **Desconocido no es sano.** Si KUA no conoce las variantes, no pide métricas. Si una variante no tiene tráfico o falta una métrica, la salud del endpoint es desconocida, salvo que otra variante supere un umbral.
- **Necesita un permiso más:** `cloudwatch:GetMetricData`, que no está en la política de arriba.

Mira [Endpoints de SageMaker](./observability.md#endpoints-de-sagemaker) para los pasos, el costo y los límites.

## Solución de problemas

| Problema | Qué hacer |
|---|---|
| Una sección dice que estas credenciales no tienen permiso | Usa **Solicitar acceso**, o agrega la acción de la política de arriba. Las service control policies y los permission boundaries también pueden denegarla |
| Toda la pestaña falla por credenciales vencidas | Vuelve a iniciar sesión, por ejemplo con `aws sso login --profile PERFIL`, y actualiza |
| Todo aparece vacío | Comprueba que el perfil sea de la región donde están los recursos |
| Muchos recursos dicen **No leído** | Superan el límite de 50 detalles por lista. Revísalos en la consola de AWS |
| AWS responde `ThrottlingException` o `Rate exceeded` | Espera antes de actualizar: otras herramientas comparten el límite de la cuenta |
| El botón de precios está deshabilitado | El perfil no tiene región. Define una y actualiza |
| No se encontró una lista pública de precios | AWS no publica ese archivo para la región, o un filtro de red lo bloquea |
| KUA ya está descargando los precios de otras regiones | Descarga dos regiones a la vez. Vuelve a intentarlo en unos segundos |
| La lista de precios tardó demasiado o no se pudo descargar | Permite HTTPS hacia `pricing.us-east-1.amazonaws.com`. KUA no sigue redirecciones, así que la página de acceso de un proxy también falla |

KUA muestra en inglés el detalle de los errores del servidor.

Para comprobar un permiso fuera de KUA con el mismo perfil:

```bash
aws sagemaker list-endpoints --max-results 1 --region us-east-1 --profile PERFIL
```

## Todavía no disponible

- **Iniciar, detener o eliminar** recursos de SageMaker desde KUA (#655, #656 y #657). La pestaña no tiene botones para eso; usa la consola o el CLI de AWS.
- **Los aceleradores en una sola vista** para EC2, Kubernetes y SageMaker (#658), y sus **métricas de uso** (#219). Mira [cómo se detectan los aceleradores](/es/architecture/accelerators).
- **Los endpoints sin invocaciones en el Advisor** (#216) y el **inventario completo en las herramientas MCP**: un agente de IA lee los hallazgos del Advisor, no esta lista de recursos.
- **Los logs** de endpoints y trabajos de entrenamiento en las aplicaciones y en log intelligence (#217).
- **Los endpoints en el selector de recursos de KUApps** (#217). Por ahora, agrégalos desde esta pestaña.
- **Las métricas de variantes shadow** (#217). Solo se recolectan las variantes de producción.

## Agentes de IA y Kiro

KUA puede agregar su servidor MCP a la configuración de Kiro. Eso cubre la instalación y el servidor MCP; KUA no se ha validado dentro del IDE real de Kiro. Para instalarlo, mira [Agentes de IA](./ai-agents.md#cursor-windsurf-gemini-cli-y-kiro) y [Kiro](./vscode.md#kiro).
