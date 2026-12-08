![TI724](https://i.ibb.co/bg90XNsQ/encabezado-ti.png)

# Guia Paso a Paso en la Consola Web de AWS

Este documento detalla cada configuracion realizada en la interfaz grafica de AWS (`us-east-1`) durante el laboratorio.

---

## Fase 1: Crear los Secretos en Systems Manager Parameter Store

1. Ingresar a la consola de AWS y confirmar la region **US East (N. Virginia) `us-east-1`** en la esquina superior derecha.
2. En el buscador superior escribir **`Parameter Store`** y abrir **AWS Systems Manager -> Parameter Store**.
3. Hacer clic en **Create parameter** para el primer secreto:
   - **Name:** `/dt-fargate-lab/paas-token`
   - **Tier:** `Standard`
   - **Type:** `SecureString`
   - **KMS key source:** `My current account` (clave por defecto `alias/aws/ssm`)
   - **Value:** Pegar el **`DT_TENANTTOKEN`** de 21 caracteres de Dynatrace.
   - Hacer clic en **Create parameter**.
4. Hacer clic en **Create parameter** para el segundo secreto:
   - **Name:** `/dt-fargate-lab/log-ingest-header`
   - **Tier:** `Standard`
   - **Type:** `SecureString`
   - **Value:** `Authorization Bearer <TOKEN_DT0S16_CON_OPENPIPELINE_LOGS_INGEST>`
   - Hacer clic en **Create parameter**.

---

## Fase 2: Crear el Stack de Repositorios ECR (Opcional)

1. Abrir **CloudFormation -> Stacks -> Create stack -> With new resources (standard)**.
2. Seleccionar **Upload a template file -> Choose file** y cargar `cloudformation/01-ecr-repos.yaml`.
3. **Stack name:** `dt-fargate-ecr`.
4. Hacer clic en **Next -> Next -> Submit**.
5. Esperar a que el estado cambie a **`CREATE_COMPLETE`**. En la pestana **Outputs** se mostraran los URIs de `OrdersApiRepositoryUri` e `InventoryServiceRepositoryUri`.

---

## Fase 3: Crear el Stack de Fargate + Dynatrace

1. Abrir **CloudFormation -> Stacks -> Create stack -> With new resources (standard)**.
2. Seleccionar **Upload a template file -> Choose file** y cargar `cloudformation/02-fargate-dynatrace.yaml`.
3. En **Specify stack details**:
   - **Stack name:** `dt-fargate-lab`
   - **DynatraceEnvironmentHost:** `mes83209.live.dynatrace.com` *(sin `https://`)*
   - **DynatraceTenantUUID:** `mes83209`
   - **DynatraceConnectionPoint:** `https://mes83209.live.dynatrace.com:443`
   - **DynatracePaasTokenParamName:** `/dt-fargate-lab/paas-token`
   - **DynatraceLogTokenParamName:** `/dt-fargate-lab/log-ingest-header`
   - **OrdersImageUri:** `public.ecr.aws/docker/library/node:20-slim`
   - **InventoryImageUri:** `public.ecr.aws/docker/library/python:3.12-slim`
   - **UseFargateSpot:** `true`
4. En **Configure stack options**:
   - En la seccion **Capabilities** al final de la pagina, marcar la casilla:
     `I acknowledge that AWS CloudFormation might create IAM resources with custom names.`
   - Hacer clic en **Next**.
5. En **Review and create**, revisar los parametros y hacer clic en **Submit**.

---

## Fase 4: Monitoreo del Despliegue y Diagnostico en Vivo

1. **Eventos de CloudFormation:** En **CloudFormation -> `dt-fargate-lab` -> Events**, verificar la creacion secuencial de `LabVPC`, `ServiceConnectNamespace`, `EcsCluster`, `InventoryService` y `OrdersService`.
2. **Estado de Tareas en ECS:** Abrir **Amazon ECS -> Clusters -> `dt-fargate-lab-cluster` -> Services -> Tasks**.
   - Si una tarea falla antes de estabilizarse, cambiar el filtro de tareas a **`Stopped`** y revisar **`Stopped reason`** y **`Exit code`** de cada contenedor.
   - En una ejecucion sana, el contenedor `initoneagent` muestra `STOPPED` con **`Exit code: 0`**, mientras `log-router`, `ecs-service-connect` y el microservicio permanecen en **`RUNNING`**.
3. **Logs de Diagnostico en CloudWatch:**
   - Abrir **CloudWatch -> Logs -> Log groups**.
   - `/ecs/dt-fargate-lab/init-oneagent`: confirma la copia de modulos hacia `/mnt/oneagent`.
   - `/ecs/dt-fargate-lab/firelens-router`: confirma la conexion TLS y respuestas `HTTP status=204` desde Dynatrace.
