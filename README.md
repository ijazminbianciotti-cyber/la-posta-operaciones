# La Posta del Jesuita · Operaciones

Herramienta interna para cuentas individuales, limpieza de camas, mantenimiento y recepción.

## Probar

1. Instalá Node.js 24 o posterior y abrí una terminal en la carpeta descomprimida.
2. Definí `ADMIN_EMAIL` y `ADMIN_PASSWORD` (12 caracteres como mínimo) en el entorno. Ejecutá `npm start`.
3. Abrí http://localhost:3000. En **Cuentas**, creá una cuenta de limpieza o mantenimiento con una contraseña individual. Usá una segunda sesión privada para entrar como trabajador.
4. En **Habitaciones**, configurá camas y fotos reales por habitación. En **Tablero**, asigná una cama. En la cuenta del trabajador, abrí **Mis tareas** y marcala lista. Los cambios aparecen normalmente en un máximo de siete segundos mientras la pantalla esté activa.
5. Probá **Reportar problema** con una foto. Recepción asigna la reparación y mantenimiento deja el arreglo para revisión. Recepción puede devolver o cerrar la tarea.

## Uso compartido

Ejecutá una instancia de `server.mjs` en un servidor Node.js con almacenamiento persistente para `DATA_DIR`. Se incluye un Dockerfile con ese directorio en `/data`. Para publicar en Internet, usá HTTPS en el proxy o proveedor, configurá `COOKIE_SECURE=1` y pasales a los trabajadores esa misma dirección. No publiqués la base de datos ni las fotos de trabajo como archivos estáticos. El proceso lee `PORT` (predeterminado 3000) y `HOST` (predeterminado 127.0.0.1). Hacé respaldos del volumen de datos con el servicio detenido o con una herramienta de respaldo de SQLite.

En Railway, actualizá el repositorio existente y usá el mismo servicio, variables y volumen en `/data`. El Dockerfile no declara un volumen: el montaje se configura en Railway.

El ZIP requiere el servidor para sincronizar, autenticar y guardar registros. Netlify Drop solo puede alojar una carpeta estática y no ejecuta este servidor con SQLite persistente. El proyecto no contiene usuarios de demostración ni contraseñas reales.

## Traer datos de recepción

En la web anterior, exportá el JSON de respaldo desde Configuración. En la nueva aplicación, entrá a **Recepción y caja → Configuración → Importar respaldo**. Se valida el formato y se importa únicamente si la base compartida aún está vacía. El archivo anterior se conserva. Reservas, consumos, ventas al público, caja, pagos e historial usan ahora la base compartida.

Cada foto vinculada a una tarea se sirve a sus participantes y a recepción. Las fotos de referencia de las habitaciones están disponibles para el personal identificado. Para probar la carga desde otro teléfono, ambos dispositivos deben usar la misma instancia.

## Invitar al equipo y usar notificaciones

En Cuentas, elegí **Invitar por correo**, indicá nombre, correo y rol y generá el enlace.
**Abrir correo** prepara un borrador en tu cliente de correo para que lo envíes.
El enlace vence en 48 horas, es de un solo uso y la persona elige su contraseña
usando el correo invitado. Crear una cuenta manualmente sigue disponible.
Las asignaciones y las menciones generan avisos dentro de la app. Los avisos se
actualizan mientras la pantalla está activa y al volver a abrirla. Una mención de
recepción permite a esa persona leer la tarea y su evidencia. Los permisos de
recepción y caja dependen del rol de la cuenta.
