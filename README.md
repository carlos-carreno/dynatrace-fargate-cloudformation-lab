![TI724](https://i.ibb.co/bg90XNsQ/encabezado-ti.png)

# Laboratorio de Observabilidad: Amazon ECS Fargate, CloudFormation y Dynatrace

Guia tecnica de implementacion, instrumentacion, envio de logs y resolucion de fallos reales para microservicios ejecutados en **Amazon ECS Fargate** con **AWS CloudFormation** y **Dynatrace**.

---

## Tabla de Contenidos

1. [Arquitectura General](#1-arquitectura-general)
2. [Estructura del Repositorio](#2-estructura-del-repositorio)
3. [Prerrequisitos y Gestion de Tokens en Dynatrace](#3-prerrequisitos-y-gestion-de-tokens-en-dynatrace)
4. [Paso 1: Configuracion de Secretos en AWS Systems Manager Parameter Store](#4-paso-1-configuracion-de-secretos-en-aws-systems-manager-parameter-store)
5. [Paso 2: Repositorios ECR (Opcional para Imagenes Propias)](#5-paso-2-repositorios-ecr-opcional-para-imagenes-propias)
6. [Paso 3: Despliegue de Microservicios Fargate + OneAgent + FireLens en CloudFormation](#6-paso-3-despliegue-de-microservicios-fargate--oneagent--firelens-en-cloudformation)
7. [Anatomia Detallada de la Task Definition](#7-anatomia-detallada-de-la-task-definition)
8. [Paso 4: Verificacion de Telemetria, Trazas y Logs](#8-paso-4-verificacion-de-telemetria-trazas-y-logs)
9. [Catalogo de Errores Reales y Soluciones (Troubleshooting)](#9-catalogo-de-errores-reales-y-soluciones-troubleshooting)
10. [Protocolo Obligatorio de Apagado y Limpieza (Teardown)](#10-protocolo-obligatorio-de-apagado-y-limpieza-teardown)

---

## 1. Arquitectura General

El laboratorio despliega dos microservicios desacoplados en **Amazon ECS Fargate** sin NAT Gateway ni Application Load Balancer (modo laboratorio de costo minimo con `FARGATE_SPOT`):

```
Internet (HTTP :80)
   |
   v
[orders-api] (Node.js 20, puerto 80)
   |-- (OneAgent CodeModules via LD_PRELOAD) ---------> Dynatrace SaaS (:443/communication)
   |-- (AWS FireLens / Fluent Bit) -------------------> Dynatrace Logs API (/api/v2/logs/ingest)
   |
   | ECS Service Connect (http://inventory-service:8081)
   v
[inventory-service] (Python 3.12, puerto 8081)
   |-- (OneAgent CodeModules via LD_PRELOAD) ---------> Dynatrace SaaS (:443/communication)
   |-- (AWS FireLens / Fluent Bit) -------------------> Dynatrace Logs API (/api/v2/logs/ingest)
```

### Componentes principales
- **VPC y Red:** VPC dedicada (`10.20.0.0/16`) con DNS habilitado, dos subredes publicas (`10.20.1.0/24` y `10.20.2.0/24`) e `InternetGateway`. Se omite NAT Gateway para evitar cargos fijos por hora.
- **ECS Service Connect:** Namespace HTTP (`dt-fargate-lab.local`) que resuelve `http://inventory-service:8081` internamente entre tareas Fargate.
- **Instrumentacion APM (Sin modificar el codigo fuente):** Contenedor `initoneagent` basado en `public.ecr.aws/dynatrace/dynatrace-codemodules:1.345` que copia los binarios en `/mnt/oneagent` y los carga en runtime mediante `LD_PRELOAD`.
- **Enrutamiento de Logs:** Contenedor sidecar `log-router` basado en `public.ecr.aws/aws-observability/aws-for-fluent-bit:stable` usando el driver `awsfirelens` con metadatos ECS habilitados (`enable-ecs-log-metadata: true`).
- **Seguridad de Credenciales:** Tokens almacenados en **AWS Systems Manager Parameter Store** (`SecureString`) e inyectados en tiempo de ejecucion por el `EcsTaskExecutionRole`.

---

## 2. Estructura del Repositorio

```text
dynatrace-fargate-lab/
|-- cloudformation/
|   |-- 01-ecr-repos.yaml            # Stack 1: Repositorios ECR con EmptyOnDelete
|   |-- 02-fargate-dynatrace.yaml    # Stack 2: VPC, Cluster ECS, Service Connect, Task Definitions y Services
|-- orders-api/
|   |-- Dockerfile                   # Imagen Node.js 20 (uso opcional con ECR)
|   |-- package.json
|   |-- server.js                    # Microservicio 1: /health, /orders, /slow, /error
|-- inventory-service/
|   |-- Dockerfile                   # Imagen Python 3.12 FastAPI (uso opcional con ECR)
|   |-- requirements.txt
|   |-- app.py                       # Microservicio 2: /health, /inventory, /reserve
|-- docs/
|   |-- guia-consola-aws.md          # Guia detallada clic a clic en la consola web de AWS
|-- README.md
```

---

## 3. Prerrequisitos y Gestion de Tokens en Dynatrace

Antes de desplegar en AWS, es indispensable distinguir los **dos secretos diferentes** que exige la integracion de Fargate con Dynatrace:

| Secreto | Tipo de Token | Formato | Donde se obtiene en Dynatrace | Donde se usa |
|---|---|---|---|---|
| **OneAgent Tenant Token** (`DT_TENANTTOKEN`) | Tenant Token interno de comunicacion OneAgent | Cadena alfanumerica corta (~21 caracteres, NO empieza por `dt0s16` ni `dt0c01`) | **Deploy Dynatrace -> Start installation -> AWS Fargate** o via API `GET /api/v1/deployment/installer/agent/connectioninfo` (con permiso `fleet-management:oneagent.connection-info:read` o `InstallerDownload`) | Variable secreta `DT_TENANTTOKEN` en la Task Definition |
| **Log Ingest Token** (`Header`) | **Platform Token** (`dt0s16.*`) o **Classic Access Token** (`dt0c01.*`) | `Authorization Bearer dt0s16....` o `Authorization Api-Token dt0c01....` | **Access tokens -> Generate platform token** (scope `openpipeline:logs:ingest`) o token clasico (`logs.ingest`) | `SecretOptions` (`Header`) en `LogConfiguration` (`awsfirelens`) |

> [!WARNING]
> **Error critico frecuente:** Pasar un token `dt0s16.*` o `dt0c01.*` en `DT_TENANTTOKEN` provoca que OneAgent inicie pero sea rechazado por Dynatrace con `HTTP 410 Gone` (`Agent DEACTIVATED`).

---

## 4. Paso 1: Configuracion de Secretos en AWS Systems Manager Parameter Store

Se utiliza **SSM Parameter Store (Tier Standard)** por tener costo `$0.00` y permitir referencia directa desde ECS (`ValueFrom`).

### Via Consola Web de AWS
1. Abrir **Systems Manager -> Parameter Store -> Create parameter** (region `us-east-1`).
2. Crear el parametro 1:
   - **Name:** `/dt-fargate-lab/paas-token`
   - **Tier:** `Standard`
   - **Type:** `SecureString`
   - **Value:** `<TU_DT_TENANTTOKEN_DE_21_CARACTERES>`
3. Crear el parametro 2:
   - **Name:** `/dt-fargate-lab/log-ingest-header`
   - **Tier:** `Standard`
   - **Type:** `SecureString`
   - **Value:** `Authorization Bearer <TU_PLATFORM_TOKEN_CON_OPENPIPELINE_LOGS_INGEST>`
     *(Si usas un Access Token clasico `dt0c01.*`, el valor debe ser `Authorization Api-Token <TU_TOKEN_CLASICO>`)*.

### Via AWS CLI
```powershell
$REGION = "us-east-1"

aws ssm put-parameter --region $REGION `
  --name "/dt-fargate-lab/paas-token" `
  --type "SecureString" `
  --value "<TU_DT_TENANTTOKEN>" `
  --overwrite

aws ssm put-parameter --region $REGION `
  --name "/dt-fargate-lab/log-ingest-header" `
  --type "SecureString" `
  --value "Authorization Bearer <TU_PLATFORM_TOKEN>" `
  --overwrite
```

---

## 5. Paso 2: Repositorios ECR (Opcional para Imagenes Propias)

En un flujo de produccion con CI/CD, los repositorios ECR se crean primero (`01-ecr-repos.yaml`) para que el pipeline construya y suba las imagenes antes de que CloudFormation cree los servicios ECS.

```powershell
aws cloudformation deploy `
  --region us-east-1 `
  --stack-name dt-fargate-ecr `
  --template-file cloudformation/01-ecr-repos.yaml
```

> [!NOTE]
> El template [02-fargate-dynatrace.yaml](cloudformation/02-fargate-dynatrace.yaml) tiene como valores por defecto `public.ecr.aws/docker/library/node:20-slim` y `public.ecr.aws/docker/library/python:3.12-slim` con el codigo embebido en `Command`, permitiendo ejecutar el laboratorio completo sin compilar imagenes en Docker Desktop. Para usar tus imagenes propias en ECR, basta con sobrescribir `OrdersImageUri` e `InventoryImageUri`.

---

## 6. Paso 3: Despliegue de Microservicios Fargate + OneAgent + FireLens en CloudFormation

### Parametros de entrada
| Parametro | Valor de ejemplo / defecto | Descripcion |
|---|---|---|
| `OrdersImageUri` | `public.ecr.aws/docker/library/node:20-slim` | URI de imagen para `orders-api` |
| `InventoryImageUri` | `public.ecr.aws/docker/library/python:3.12-slim` | URI de imagen para `inventory-service` |
| `DynatraceEnvironmentHost` | `mes83209.live.dynatrace.com` | Host de Dynatrace **sin** `https://` |
| `DynatraceTenantUUID` | `mes83209` | Environment ID / Tenant UUID |
| `DynatraceConnectionPoint` | `https://mes83209.live.dynatrace.com:443` | Endpoint de comunicacion OneAgent |
| `DynatracePaasTokenParamName` | `/dt-fargate-lab/paas-token` | Nombre del parametro SSM con `DT_TENANTTOKEN` |
| `DynatraceLogTokenParamName` | `/dt-fargate-lab/log-ingest-header` | Nombre del parametro SSM con el header de logs |
| `UseFargateSpot` | `true` | Usa capacidad `FARGATE_SPOT` para reducir costos |

### Comando de despliegue
```powershell
aws cloudformation deploy `
  --region us-east-1 `
  --stack-name dt-fargate-lab `
  --template-file cloudformation/02-fargate-dynatrace.yaml `
  --capabilities CAPABILITY_NAMED_IAM `
  --parameter-overrides `
    DynatraceEnvironmentHost="mes83209.live.dynatrace.com" `
    DynatraceTenantUUID="mes83209" `
    DynatraceConnectionPoint="https://mes83209.live.dynatrace.com:443" `
    UseFargateSpot="true"
```

---

## 7. Anatomia Detallada de la Task Definition

Cada servicio Fargate (`orders-api` e `inventory-service`) define **3 contenedores** y **1 volumen efimero compartido**:

1. **Volumen `oneagent`:**
   - Compartido entre `initoneagent` (escritura) y la aplicacion (solo lectura).
2. **Contenedor 1: `initoneagent` (`Essential: false`, `User: '0'`):**
   - **Imagen:** `public.ecr.aws/dynatrace/dynatrace-codemodules:1.345`
   - **Usuario:** `User: '0'` obligatorio porque en Fargate el volumen compartido pertenece a `root` y el usuario por defecto de la imagen no tiene permisos de escritura (`mkdir /mnt/oneagent/agent: permission denied`).
   - **Comando:**
     ```yaml
     Command:
       - k8s-init
       - --source=/opt/dynatrace/oneagent
       - --target=/mnt/oneagent
       - --technology=nodejs   # o python para inventory-service
     ```
     En `dynatrace-codemodules:1.345` (`dynatrace-bootstrapper v1.4.3`), el *Entrypoint* es `dynatrace-bootstrapper`, por lo que requiere el subcomando `k8s-init`.
   - **Logs:** Enviados a CloudWatch (`/ecs/dt-fargate-lab/init-oneagent`) para auditar la extraccion del agente.
3. **Contenedor 2: `log-router` (`Essential: true`):**
   - **Imagen:** `public.ecr.aws/aws-observability/aws-for-fluent-bit:stable`
   - **FirelensConfiguration:** `Type: fluentbit`, `enable-ecs-log-metadata: 'true'`.
   - **Logs:** Enviados a CloudWatch (`/ecs/dt-fargate-lab/firelens-router`) para verificar el estado HTTP hacia Dynatrace (`HTTP status=204`).
4. **Contenedor 3: Aplicacion (`orders-api` / `inventory-service`, `Essential: true`):**
   - **Dependencias:** `initoneagent` (`COMPLETE`) y `log-router` (`START`).
   - **Variables de entorno clave:**
     - `LD_PRELOAD=/mnt/oneagent/agent/lib64/liboneagentproc.so`
     - `DT_LOGSTREAM=stdout`
     - `DT_LOGLEVELCON=INFO`
     - `DT_TENANT` y `DT_CONNECTION_POINT`
   - **Secrets:** `DT_TENANTTOKEN` desde SSM Parameter Store.
   - **LogConfiguration (`awsfirelens`):**
     - `Host`: `mes83209.live.dynatrace.com` (sin esquema `https://`)
     - `URI`: `/api/v2/logs/ingest?Content-Type=application/json`
     - `SecretOptions`: `Header` desde SSM Parameter Store.

---

## 8. Paso 4: Verificacion de Telemetria, Trazas y Logs

### 8.1 Inspeccionar descarga del modulo OneAgent y arranque de FireLens en AWS
```powershell
aws logs tail /ecs/dt-fargate-lab/init-oneagent --region us-east-1 --since 15m --format short
aws logs tail /ecs/dt-fargate-lab/firelens-router --region us-east-1 --since 15m --format short
```
Salida esperada en `init-oneagent`:
```text
{"level":"info","msg":"successfully copied (filtered)","from":"/opt/dynatrace/oneagent","to":"/mnt/oneagent","technology":"nodejs"}
{"level":"info","msg":"creating symlink","points-to(relative)":"1.345.93.20261023-231338","location":"/mnt/oneagent/agent/bin/current"}
```
Salida esperada en `firelens-router`:
```text
[ info] [output:http:http.1] mes83209.live.dynatrace.com:443, HTTP status=204
```

### 8.2 Generar trafico de prueba
Obtener la IP publica de la tarea `orders-api` y ejecutar peticiones normales, lentas y con error:
```powershell
$TASK_ARN = aws ecs list-tasks --region us-east-1 --cluster dt-fargate-lab-cluster --service-name orders-api --desired-status RUNNING --query "taskArns[0]" --output text
$ENI_ID = aws ecs describe-tasks --region us-east-1 --cluster dt-fargate-lab-cluster --tasks $TASK_ARN --query "tasks[0].attachments[0].details[?name=='networkInterfaceId'].value" --output text
$PUBLIC_IP = aws ec2 describe-network-interfaces --region us-east-1 --network-interface-ids $ENI_ID --query "NetworkInterfaces[0].Association.PublicIp" --output text

curl "http://${PUBLIC_IP}/health"
curl "http://${PUBLIC_IP}/orders?item=laptop&qty=2"
curl "http://${PUBLIC_IP}/orders?item=tablet&qty=1"   # HTTP 404 desde inventory-service
curl "http://${PUBLIC_IP}/slow?ms=1200"               # Latencia controlada
curl "http://${PUBLIC_IP}/error"                      # HTTP 500 en orders-api
```

### 8.3 Consultas DQL en Dynatrace (Logs / Notebooks)
```dql
fetch logs, from:now()-30m
| filter ecs_cluster == "dt-fargate-lab-cluster"
| sort timestamp desc
```

> [!NOTE]
> En AWS Fargate, OneAgent en modo *Application-only* (`dynatrace-codemodules`) **no crea entidades `HOST`**. Crea entidades **`Service`** (PurePath, Service Flow, tasas de error y latencia) y **`Process Group / Process Group Instance`**. Para obtener metricas de infraestructura de ECS (CPU%, Memoria%, tareas activas/caidas), se debe conectar la integracion de AWS CloudWatch en Dynatrace (**Cloud Integrations -> AWS**).

---

## 9. Catalogo de Errores Reales y Soluciones (Troubleshooting)

| Error observado | Donde se diagnostica | Causa raiz | Solucion aplicada |
|---|---|---|---|
| `ECS Deployment Circuit Breaker was triggered` | **ECS -> Cluster -> Service -> Tasks (Stopped)** (`stoppedReason`) | CloudFormation oculta el detalle cuando las tareas fallan repetidamente | Revisar `stoppedReason` y `exitCode` de cada contenedor en tareas `Stopped` |
| `CannotPullContainerError: public.ecr.aws/dynatrace/oneagent-codemodules:python: not found` | `stoppedReason` en tarea ECS | Nombre de repositorio y tag incorrectos (`oneagent-codemodules` no existe en ECR Public; Dynatrace no usa `:latest`) | Usar `public.ecr.aws/dynatrace/dynatrace-codemodules:1.345` |
| `Error: unknown command "/opt/dynatrace/oneagent/dynatrace-bootstrapper"` | CloudWatch Log Group `/ecs/dt-fargate-lab/init-oneagent` | La imagen `dynatrace-codemodules:1.345` ya tiene `dynatrace-bootstrapper` como `ENTRYPOINT` | Usar `Command: ["k8s-init", "--source=/opt/dynatrace/oneagent", "--target=/mnt/oneagent", "--technology=..."]` |
| `Error: mkdir /mnt/oneagent/agent: permission denied` | CloudWatch Log Group `/ecs/dt-fargate-lab/init-oneagent` | El contenedor `initoneagent` corre sin privilegios sobre el volumen efimero de Fargate | Agregar `User: '0'` en `initoneagent` |
| `HTTP status=401` (`unsupported authorization scheme 'Api-Toke'`) o `HTTP status=403` (`missing openpipeline:logs:ingest`) | CloudWatch Log Group `/ecs/dt-fargate-lab/firelens-router` | Esquema incorrecto (`Api-Token` vs `Bearer`), token sin scope `openpipeline:logs:ingest` o `https://` incluido en `Host` | `dt0s16.*` usa `Authorization Bearer` + scope `openpipeline:logs:ingest`; `dt0c01.*` usa `Authorization Api-Token` + `logs.ingest`; `Host` sin `https://` |
| `Agent DEACTIVATED / HTTP 410 Gone` | Logs stdout del contenedor de aplicacion (`DT_LOGSTREAM=stdout`) | `DT_TENANTTOKEN` invalido (se uso un token API/Platform en lugar del `tenantToken` de OneAgent) | Usar el `tenantToken` corto de `/api/v1/deployment/installer/agent/connectioninfo` o del asistente *Deploy Dynatrace* |

---

## 10. Protocolo Obligatorio de Apagado y Limpieza (Teardown)

Para retornar el costo de AWS a `$0.00` al finalizar la sesion:

```powershell
$REGION = "us-east-1"

aws cloudformation delete-stack --region $REGION --stack-name dt-fargate-lab
aws cloudformation wait stack-delete-complete --region $REGION --stack-name dt-fargate-lab

aws cloudformation delete-stack --region $REGION --stack-name dt-fargate-ecr

aws ssm delete-parameters --region $REGION --names "/dt-fargate-lab/paas-token" "/dt-fargate-lab/log-ingest-header"
```
Adicionalmente, revocar en Dynatrace los tokens temporales generados durante la prueba.
