# TODOs — rehacer desde cero (2026-12-16)

Reglas nuevas (del usuario):

1. **Solo se toca `mcp/`** (salvo esta tabla). Workarounds desde la API socket existente.
2. **Nada se marca como hecho por tests de código.** No hay tests unitarios propios en este
   redo a propósito. Solo cuenta lo que el usuario ve funcionando **dentro de Minecraft**,
   como jugador. Si no se ve en el juego, no funciona, aunque el código sea bonito.
3. **Objetivos empíricos/generales**: no casos exactos. "Peleense" hoy, "pégale al cerdo"
   mañana, contra un jugador/x otro día — el blanco se lee del mensaje. Ídem baile/wander/casa.
4. Chat global debe llegar a los dos bots; whisper (MSG) solo al destinatario.
5. Un commit por conjunto coherente, con la verificación en vivo anotada al lado.

| ID | Issue | Se verifica EN EL JUEGO cuando… | Estado |
|---|---|---|---|
| T01 | Visión/superficie pésima ("plano" en una montaña; no ve el bloque bajo sus pies) | `get_vision` reporta el bloque bajo los pies igual que un `blockAt` ahí mismo, y el veredicto coincide con el terreno que se ve en pantalla en 2+ sitios distintos (llano y pendiente) | ABIERTO |
| T02 | fillBlocks desconecta al bot (rellena donde está parado) | Se intenta rellenar la caja donde está un bot y se rehúsa sin desconectarlo; el relleno vacío sí se coloca | ABIERTO |
| T03 | Desconexiones sin motivo legible (`[object Object]`) y acción perdida | Una desconexión aparece como evento con texto legible y la tarea queda marcada interrumpida, no fingiendo que sigue | ABIERTO |
| T04 | Si el bot muere nadie se entera | Al morir un bot aparece el evento `bot_died` sin tener que preguntar | ABIERTO |
| T05 | Lentitud/acciones bloqueantes de ~30 s | Un comando largo responde al instante con `job_id` y sigue en el juego; el resultado se recoge después | ABIERTO |
| T06 | Dos+ bots siempre uno a la vez; spawn del 2º a mano | Los dos bots entran con `start_bot` (el segundo vía create-agent) y dos órdenes simultáneas mueven a ambos a la vez (posiciones antes/después) | ABIERTO |
| T07 | Pelea bot-vs-bot (y contra cualquier blanco) sin knockback visible | Con ambos en survival y a la vista: se pegan, bajan de vida los dos lados cuando toca, y hay empuje visible al golpear. Blanco general: jugador, perro, cerdo, tortuga, zombie… lo que se nombre | ABIERTO |
| T08 | Wander/dance imposibles (`newAction` apagado; sneak sin comando) | Escribiendo "deambula"/"pasea" el bot deambula sin romper nada; "baila"/"perrea" baila lo que el juego permite (saltitos + golpes al aire; sneak no existe como comando). La intención la explora el usuario con palabras nuevas | ABIERTO |
| T09 | Bot quieto mientras la IA piensa | Sin órdenes, el bot deambula solo en vez de quedarse estatua (idle-wander persistente) | ABIERTO |
| T10 | Chat del juego lleno de basura (admin/fillBlocks/collected blocks) + errores anunciados ("The command has no name") | Jugando no se ensucia la pantalla: ni comandos inválidos salen al chat (el bridge ni los emite) ni ruido de servidor en el buzón | ABIERTO |
| T11 | Chat juego↔host/mando: debe leerse y reaccionarse desde Minecraft, sin venir a este chat a avisar | El usuario escribe en MC (global: llegan los dos bots y reaccionan los dos; MSG a beto: reacciona solo beto) y el bot hace lo pedido **en el juego** (venir, pelear con el blanco nombrado, bailar, deambular, casa, conseguir material). Intenciones compuestas ("ven a mi casa a matar la tortuga") se ejecutan en orden | ABIERTO |
| T12 | Comunicación entre bots y saber quién hizo qué | Mensajes bot→bot quedan atribuidos; el daño queda atribuido a sus posibles fuentes | ABIERTO |
| T13 | Persistencia por bot: personalidad/tarea/progreso entre sesiones, muertes y reinicios | Se deja una tarea ("casa: paso 1/3"), se reinicia TODO (terminal/MCP) otro día, y el bot sigue sabiendo en qué iba al volver a entrar con el mismo nombre | ABIERTO |
| T14 | No defiende al jugador; PvP sin arma | Con un golem pegándole al jugador junto al bot, el bot (con arma equipada) ataca al golem sin que le emitan cada golpe | ABIERTO |
| T15 | Instinto de preservación lento/tonto (corre en círculos del fuego) | Al prenderlo fuego huye en línea recta alejándose de la fuente, rápido | ABIERTO |
| T16 | Sin water-drop: caer de alto = daño/muerte | Parado arriba, baja solo sin daño (escalera segura paso a paso) o no salta si no hay bajada | ABIERTO |
| T17 | No sigue instrucciones/conteos (tala de más, otro árbol) | "Consigue exactamente 2 oak_log" → el inventario sube exactamente 2 y el reporte lo dice; si no cuadra, el reporte lo dice en contra, no maquilla | ABIERTO |
| T18 | Construcción sin plan (a través de paredes, logs en vez de planks, sin puerta, techo de tierra, tierra adentro) | Siguiendo un plan verificado se construye una casita: material pedido, puerta, techo correcto, interior vacío de bloques sueltos — verificado con scan al final | ABIERTO |
| T19 | Segunda instancia MCP: "No agent registered" contra bot vivo | Una instancia MCP recién abierta responde estado de un bot que ya estaba en juego, sin `start_bot` previo | ABIERTO |
| T20 | (nueva) Intención empírica general desde MC, sin casos exactos | Ver T11/T07/T08 con palabras/blancos nunca usados antes en la prueba: perro, cerdo, tortuga, zombie; "perrea", "pasea", "ven a mi casa y mata la tortuga" | ABIERTO |

Notas de alcance honesto (no son aprobados, son límites):
- Sneak (shift) no existe como comando de bot: el baile máximo posible es saltitos + golpes al aire.
- Knockback: la física del golpe es del servidor/juego; desde `mcp/` solo se puede golpear y observar. Si el bot regresa corriendo al blanco al instante, el empuje se ve poco — se reporta tal cual se vea.
- Chat público con 2 bots: el proceso del bot ignora el chat público si hay otro bot en juego (código original en `src/`, intocable por la regla de solo-`mcp/`). El log sí registra lo que cada proceso sí recibió; whisper siempre llega y solo a su destinatario. Si el global no llega a los procesos, ningún workaround en `mcp/` lo puede inventar — se reporta como límite, no como hecho.
- La comprensión de una palabra nunca vista mañana: el watcher del bridge trabaja con clases de intención/sinónimos amplios; la interpretación semántica libre la hace la cabeza del chat leyendo el inbox en cada turno. Ninguna de las dos se marca como resuelta sin verse en el juego.
