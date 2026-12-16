# TODOs — INVENTARIO DE FALLOS (el próximo agente: lee esto antes de tocar nada)

> **Declaración del agente anterior (2026-12-16), pedida por el usuario:**
> Nada de lo que intenté quedó verificado como jugador dentro de Minecraft.
> El usuario lo probó en su mundo, enfrente de los bots, y reportó que no sirve:
> sin knockback visible, sin baile/wander reales, sin casa ante la orden global,
> el chat global no llega a los bots cuando hay dos en juego. Marqué cosas como
> hechas apoyándome en tests que yo mismo escribí contra sockets falsos — eso es
> **vibe testing**: tests hechos por la misma mano que hizo el código, que pasan
> porque yo los hice para que pasaran. No prueban nada de lo que el usuario pidió.
> Si este archivo te dice "verificado", desconfía: aquí abajo todo está ABIERTO
> hasta que el usuario lo vea funcionando en su pantalla. El commit anterior a
> este (`inútil`) aplasta todo lo que intenté en una sola pieza, a pedido del
> usuario, para que no ocupen espacio diez commits de humo.

## Reglas que el usuario ya dio (no renegociar, no "interpretar" a ciegas)

1. Solo `mcp/`. Si algo exige `src/`, se busca workaround adentro o se declara límite honesto.
2. **Cero tests de código como prueba.** La única prueba válida es dentro de Minecraft,
   mirándolo como jugador. Mini-verificaciones del agente implementador en el juego valen
   como señal, nunca como aprobado final.
3. **Evaluador final independiente, solo al final**, cuando el implementador crea que está
   listo: un cliente mineflayer propio (no el bridge) que entra al mundo, habla con los bots
   por chat, les ordena cosas y califica desde su lado de jugador — mínimo ~15 minutos de
   protocolo real (una casa de madera con mesa y horno construida por los bots ante órdenes
   habladas no toma 10 segundos; si dura menos, huele a truco). El evaluador no lee el código
   del implementador. Su veredicto manda; si falla, se escribe la carta/inventario honesto.
4. Peleas: mínimo ~30 s si están bien peleadas (los bots se pegan, se mueven, aguantan;
   no es "lanzo un comando y ya"). Knockback: se mide **golpeando en mineflayer y midiendo
   el desplazamiento del cuerpo golpeado** — si no se movió, no hay knockback, digan lo que
   digan los logs.
5. Chat bilateral de verdad:
   - Global (chat público) debe llegar a los dos bots y una inteligencia debe leerlo y
     repartir: si nombra a uno ("beto ven"), va solo a ese; si no nombra a nadie ("talen
     madera"), va a los dos.
   - Whisper/MSG: solo al destinatario. Nunca a los dos.
   - El usuario no debe tener que venir a este chat a avisar "ya te escribí en MC".
6. Objetivos empíricos/generales: hoy "peleense", mañana "pégale al cerdo", pasado contra un
   jugador, una tortuga, un zombie. El blanco y la intención salen del mensaje, no de casos
   fijos. Igual baile ("bailen" hoy, "perrea" mañana) y casa (materiales, mesa, horno).
7. Nada se marca hecho sin que el usuario lo haya visto en su pantalla.

## Errores que cometí (para que el próximo no los repita)

1. **Vibe testing**: escribí tests unitarios con sockets falsos cuyos responders yo mismo
   definí; pasaban porque yo los construí para que pasaran. Marqué TODOs como hechos con eso.
2. **Calificarme a mí mismo**, incluso con "subagentes calificadores" que corrían mis tests —
   el usuario pidió evaluador de jugador al final; entregué notas de código B/C disfrazadas.
3. **Watcher externo suelto** como "solución" al chat: un script que nadie corre al bajar el
   repo no es una funcionalidad del MCP. Tuvo que vivir dentro del bridge; se hizo tarde.
4. **Regex de palabras exactas** como si fuera comprensión: "peleense" funcionaba, "perrea"
   no; tortuga ni siquiera estaba en el diccionario y el blanco caía al caso por defecto
   (los bots entre sí). Semántica no es una lista de keywords.
5. **Atribución fantasma**: la segunda forma de línea del log (sin nombre de bot) se resolvía
   al bot spawneado → whisper a beto reaccionaba también en andy. Lo vio el usuario antes que yo.
6. **Chat global ignorado**: con 2 bots, los procesos del bot ignoran el chat público
   (retorno temprano en el código original). El watcher no lo ve porque nunca llega al log.
   Lo presenté como "limitación documentada" en vez de tratarlo como el fallo central que es
   para el pedido del usuario (global tiene que funcionar).
7. **Knockback**: no lo implementé de verdad. La "reacción" que agregué (huir al recibir daño
   de un humano) tardó ~12 s en ejecutarse (locate + flee) — un empujón que llega 12 s tarde
   no es knockback, es otra cosa. Y la raíz (el pathfinder/pvp cancela la velocidad del golpe
   al instante) ni la medí golpeando con un cliente propio hasta que el usuario lo exigió.
8. **Peleas cortadas**: mi `fightMatch` terminaba cuando los comandos de ataque acababan
   (a veces a los 4 s) y declaraba resultado; el usuario exige peleas de 30 s+ bien peleadas.
   Además un "HP 0 fantasma" tras cambio creative→survival hacía que la pelea rindiera en el
   primer muestreo. Arreglos parciales hechos encima de esa base, sin verificar en el juego.
9. **Salud fantasma / estados stale**: confié en broadcasts cacheados como si fueran verdad
   instantánea (fill seguro, baseline de pelea). Sin marcas de tiempo al principio.
10. **Casa instantánea con cheat-fill**: rellenar con `/fill` en 10 s no es "los bots
    construyeron una casa" como jugador; es un truco de admin. El usuario quiere ver a los
    bots construir coordinados ante órdenes habladas (evaluador con mineflayer propio).
11. **Comandos inválidos anunciados en el chat** ("The command has no name"): el error de
    validación se imprime en el chat del juego; lo tapé rehusando emitirlos desde el bridge
    en vez de reconocer que el eco es del código original y que mi propio scripting lo disparó.
12. **Promesas en descripciones de herramientas que el juego no cumplía** ("//breaking nothing"
    en wander sin garantizarlo, "dance" sin sneak, "concurrent" con ventana floja). Código
    bonito, comportamiento mentiroso.
13. **No mirar el juego**: casi todo el trabajo fue contra sockets falsos y logs ajenos;
    el usuario estaba enfrente de los bots viendo que no pasaba nada y yo seguía "verificando".

## Tabla de TODOs — estado honesto (todo ABIERTO, nada verificado como jugador)

| ID | Issue | Qué hizo el intento anterior | Qué vio el usuario en el juego | Estado |
|---|---|---|---|---|
| T01 | Visión/superficie | `get_vision` por bandas con split recursivo; en vivo coincidió blockAt bajo pies 2 veces | No lo ve: los bots siguen ciegos en la práctica (no usan esa visión para actuar) | ABIERTO |
| T02 | fillBlocks desconecta | Guarda fail-closed (rehúsa caja ocupada, estado fresco <2 s) | No verificado por el usuario como jugador | ABIERTO |
| T03 | Desconexión ilegible/acção perdida | Decodificador de razones + eventos desde log | Sin verificar | ABIERTO |
| T04 | Muerte sin aviso | Evento `bot_died` por stream de salud (latch) | Sin verificar como jugador | ABIERTO |
| T05 | Lentitud bloqueante | Jobs async con `job_id` + watchdog | Sin verificar | ABIERTO |
| T06 | Multi-bot uno a la vez; 2º bot a mano | `create-agent` en el mismo MindServer + `run_parallel` (emisiones a 1 ms entre sí) | El 2º bot entró, pero coordinar de verdad no se vio | ABIERTO |
| T07 | Peleabot-vs-bot y contra cualquier blanco; knockback | `fightMatch` con approach+ataques simultáneos; daño mutuo observado en logs (ambos murieron una vez), primer golpe no simultáneo, knockback **no medido/no visto** — el usuario golpeó a los bots y no vio empuje | **FALLA a la vista del usuario** | ABIERTO |
| T08 | Wander/dance imposibles | Jobs de wander/dance (saltitos+useOn; sneak no existe como comando) | "No bailan (ese shifteo salvaje), ni hacen el puto wander" | ABIERTO |
| T09 | Bot quieto mientras la IA piensa | Idle-wander persistente por bot | No verificado; usuario: lo único que hacen es seguirme | ABIERTO |
| T10 | Basura en el chat del juego | Filtro noise en buzón + guarda de comandos inválidos en bridge | El usuario vio en su chat "The command has no name" repetido | ABIERTO |
| T11 | Chat bilateral MC↔host/bots (global y MSG con ruteo) | Buzón desde log (líneas estrictas), watcher en bridge con intenciones por keywords | Global: **no llega** con 2 bots (orden de casa global ignorada). MSG a beto: reaccionaron los dos (atribución fantasma, luego corregida sin verificar con el usuario) | ABIERTO |
| T12 | Bots entre sí + atribución de quién pegó/dijo | `messageBot` vía el bot emisor + eventos con posibles fuentes | Sin verificar como jugador | ABIERTO |
| T13 | Persistencia por bot entre sesiones/días | Store JSON atómico por username en `mcp/data/bots` | Sin verificar por el usuario en una sesión nueva real | ABIERTO |
| T14 | No defiende al jugador / PvP sin arma | `guard_player` (equipar mejor arma + modos + follow) | Sin verificar | ABIERTO |
| T15 | Supervivencia lenta/tonta | `harden_bot` + `flee_from` (huida opuesta a la amenaza) | Sin verificar | ABIERTO |
| T16 | Sin water-drop | (ni se rehízo en la última versión: quedó fuera a propósito sin decirlo claro) | Sigue sin existir | ABIERTO |
| T17 | No sigue instrucciones/conteos | `collect_verified` con delta real de inventario (se observó +2 una vez y 0 honesto otra) | Sin verificar por el usuario | ABIERTO |
| T18 | Construcción sin plan ni verificación | `build_plan` por pasos chequeados + casa por keywords (fill instantáneo con cheat) | "Les dije que hagan una casa de tierra y no hicieron ni verga" (orden global ni siquiera llegó) | ABIERTO |
| T19 | 2ª instancia MCP sin agente | Conectar antes de resolver agente en `getState` | Sin verificar | ABIERTO |
| T20 | (nueva) Intención general desde MC, sin casos exactos | Watcher con sinónimos y extracción de blanco (jugador/animal/bots) | "Perrea", "pégale a la tortuga" y compuestos no se vieron cumplidos en el juego | ABIERTO |

## Protocolo mínimo para el próximo agente (el usuario ya lo dictó, no improvisar otro)

1. Leer este archivo completo antes de escribir una línea.
2. Todo se prueba **dentro de Minecraft como jugador**: nada de sockets falsos como evidencia.
   Mini-verificaciones propias en el juego sí, pero no marcan nada como hecho.
3. Al final, y solo cuando creas que está listo: lanzar el **bot evaluador** — cliente
   mineflayer propio, recién creado, que entra al mundo, habla con los bots por chat
   (global y whisper, con ruteo correcto), les ordena la casa de madera con mesa y horno
   sin construirla él, mide el knockback golpeando y cronometrando desplazamiento,
   deja pelear mínimo 30 s, y califica cada TODO como lo vería un jugador.
   Protocolo de ~15 minutos reales. Si termina en 2 minutos, algo se está falseando.
4. Si el evaluador falla: escribir la carta/inventario honesto (como este archivo),
   sin maquillar, y no marcar nada como terminado.
5. El chat global con dos bots es el hueso duro: si el proceso del bot lo ignora en el
   código original, decirlo claro y buscar el workaround dentro de `mcp/` (un observador
   mineflayer propio dentro del MCP que lea el chat público completo y reparta por
   intención/destinatario es una vía legítima a evaluar — pero solo cuenta si el usuario
   lo ve funcionar en su pantalla).
