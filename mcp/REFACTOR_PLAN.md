# Mega Plan — Refactor de `mcp/` y memoria escalable

Estado: **propuesta, sin implementar**. Nada de esto está commiteado. Base: `develop` @ `2f27c93`.

## Índice
1. [Diagnóstico actual de `mcp/`](#1-diagnóstico-actual-de-mcp)
2. [Decisión de lenguaje](#2-decisión-de-lenguaje-js-vs-typescript-vs-python)
3. [Arquitectura modular propuesta](#3-arquitectura-modular-propuesta-mcpsrc)
4. [Framework de memoria escalable](#4-framework-de-memoria-escalable-el-corazón-del-proyecto)
5. [Plan por fases y división de trabajo con OpenCode](#5-plan-por-fases-y-división-de-trabajo-con-opencode)

---

## 1. Diagnóstico actual de `mcp/`

| Archivo | Líneas | Tamaño | Responsabilidad principal |
|---|---:|---:|---|
| `bridge.js` | 1351 | 81 KB | Conexión socket.io al MindServer, arrancar/parar bots, leer logs, rutear chat y eventos, inbox, jobs async, visión/escaneo, fill seguro, wander/dance, memoria de bots, perfiles |
| `brain.js` | 1105 | 80 KB | Cerebro: reflex + planner, prompts, normalización de acciones, memoria (historial, TTL, hechos), eventos (golpe/muerte/pickup), llegada/entrega, idle wander, dodge, supervivencia, lease |
| `server.js` | 529 | 30 KB | Servidor MCP stdio: registra ~35 herramientas y arranca el brain |
| `live.js` | 260 | 15 KB | Helpers puros: parseo de logs, desconexiones, escaneo de bloques, perfil de superficie |
| `builder.js` | 228 | 14 KB | Casa de madera bloque por bloque con verificación |
| `schema.js` | 109 | 5 KB | Command specs de Mindcraft → herramientas MCP (Zod) |
| `store.js` | 102 | 5 KB | JSON persistente por bot en `mcp/data/bots/<nombre>.json` |
| `README.md` | 192 | 12 KB | Setup |
| `TODOS.md` | — | — | Lista local de TODOs abiertos (ya fuera de git) |
| `tests/unit/` | 16 archivos | — | 107 tests unitarios (sockets/mundos falsos) |
| `tests/agent/` | 3 archivos | — | Tests de integración del cliente MCP |

**Por qué los bugs se encadenan:**

- **`brain.js` es un monolito.** La clase `Brain` (líneas 238–1042, ~800 líneas) mezcla en el mismo sitio: prompts (`REFLEX_RULES` ~5.3k caracteres, `PLANNER_RULES` ~3.4k), memoria, ciclo de vida de planes, guardas anti-repetición, ruteo de chat/eventos, hook de llegada/entrega, throttle de eventos, pickup, idle wander, dodge y supervivencia. `handle()` sola ocupa ~110 líneas con parches T40/T42/T43/T44 metidos dentro. Hay ~79 menciones a IDs de TODO en el archivo.
- **Cada bug se arregla con otra guarda local.** T42, T43 y T44 añadieron condiciones sobre flags sueltos (`delivered`, `order_seq`, `last_ephemeral`, `prev_plan`, `event_cut_t`...). No existe un estado explícito de "qué tarea está activa / terminada", así que cada caso nuevo puede chocar con los anteriores (entregas repetidas, bailes viejos, frases fantasma).
- **Sin tipos estáticos.** El estado por bot es un objeto sin forma declarada; la respuesta del modelo se parsea como JSON libre (`parseJsonReply`) y se corrige a mano en `normalizeAction`. Un campo mal escrito no se detecta hasta jugar.
- **Contratos implícitos.** Acción, plan, evento y registro de memoria no tienen esquema; el modelo puede devolver cualquier cosa y el código lo "adivina".
- **`bridge.js` también mezcla capas:** transporte, ciclo de vida de procesos, percepción (visión/escaneo) y comportamientos (wander, fight, guard).

---

## 2. Decisión de lenguaje (JS vs TypeScript vs Python)

| Criterio | JavaScript (actual) | **TypeScript (Node 20)** | Python |
|---|---|---|---|
| Runtime | Node 20, igual que Mindcraft/Mineflayer | **El mismo Node 20**, sin procesos extra | Otro proceso; hay que hablar con el MCP por stdio/IPC |
| Tipos estáticos | No | **Sí**, interfaces estrictas | Sí con type hints + mypy/pyright (opcional) |
| Validar salidas del LLM en runtime | Manual | **Zod** (ya es dependencia de `mcp/`, v4) | Pydantic |
| Reutilizar código actual | Directo | **Directo**: JS es TS válido; migración archivo por archivo | Reescribir todo |
| Detectar errores de OpenCode | Solo tests | **`tsc --noEmit` + tests**: un campo inventado o tipo incorrecto falla solo | mypy, pero con reescritura previa |
| Riesgo / tiempo | 0 | Bajo–medio (incremental) | Alto (reescritura + fricción IPC) |
| Ecosistema de memoria/IA | Bueno | Bueno | Muy bueno (pero no compensa la reescritura) |

**Recomendación: TypeScript sobre Node 20.**

- Mismo runtime que Mineflayer/MindServer: cero overhead de IPC y se puede importar código JS existente sin adaptadores.
- Interfaces estrictas + **validación Zod en runtime** para cada salida del LLM (reflex, plan), cada acción, cada evento y cada registro de memoria.
- **`tsc --noEmit` + `node --test` funcionan como detector automático de errores cuando OpenCode escribe código**: si inventa un campo, rompe un contrato o deja un caso sin cubrir, falla antes de llegar al juego.
- Python solo tendría sentido para un agente externo, y eso **ya lo permite el MCP** de forma agnóstica (OpenCode, Claude Code, etc.). Meter Python dentro del cerebro añadiría procesos y serialización sin ganar nada.
- Nota: el `typescript` que hay en el `node_modules` raíz es 3.9.10 (viejo). Añadir TypeScript 5.x como devDependency de `mcp/`.

Estrategia: crear `mcp/src/*.ts`, compilar a `mcp/dist/` (o ejecutar con `tsx`), y dejar los `.js` actuales funcionando hasta que cada módulo esté migrado y verificado. **`src/` de Mindcraft se queda en JS y no se toca.**

---

## 3. Arquitectura modular propuesta (`mcp/src/`)

Objetivo: ~150–300 líneas por módulo, una sola responsabilidad, dependencias en una sola dirección.

```
mcp/src/
  types/          tipos compartidos (BotState, Action, Plan, GameEvent, MemoryRecord)
  schemas/        esquemas Zod: reflexReply, planReply, action, event, memoryRecord
  memory/
    working.ts    capa 1: memoria de trabajo (RAM, TTL estricto)
    episodic.ts   capa 2: log episódico (ring buffer con timestamps)
    semantic.ts   capa 3: memoria durable por bot (JSON versionado)
    retrieval.ts  selección top-K por turno + presupuesto de tokens
  state/
    taskMachine.ts  IDLE | PLANNING | EXECUTING | VERIFYING | DONE | FAILED | CANCELLED
    goals.ts        objetivos multi-parte (T24) y cambios a mitad de tarea
  perception/
    snapshot.ts     estado del mundo compacto
    visibility.ts   T46: bloques visibles en superficie / línea de vista
    inventory.ts    chequeo de inventario antes de recolectar
  brain/
    reflex.ts       decisión rápida (primera acción + frase)
    planner.ts      plan multi-paso y replanificación
    guardrails.ts   reglas anti-alucinación / anti-repetición (declarativas)
    prompts.ts      prompts cortos por rol
  execution/
    runner.ts       ejecutar comandos y esperar resultados reales
    results.ts      T45: normalizar éxito/fallo y motivo real
    delivery.ts     llegada + entrega (T43) como pasos verificados
  bridge/           MindServerBridge (transporte, procesos, logs)
  server/           herramientas MCP
  app.ts            composición: cablea todo
```

Reglas de diseño:
- `brain/` **decide**, `execution/` **ejecuta y verifica**, `state/` **dice qué está activo**, `memory/` **recuerda**. Ningún módulo escribe en el estado de otro directamente.
- **Máquina de estados de tareas:** una tarea solo pasa a `DONE` si `execution/results.ts` lo verificó contra mundo/inventario. Un golpe, muerte o pickup nunca puede sacar una tarea de `DONE` (elimina repeticiones fantasma). Si falla → `FAILED` con motivo, y el bot lo dice honestamente (T45).
- `bridge/` y `server/` quedan desacoplados del brain: con `MINDCRAFT_BRAIN=0` no se instancia nada de `brain/`, y OpenCode u otro agente externo maneja a Mateo sin conflictos (T47).

---

## 4. Framework de memoria escalable (el corazón del proyecto)

Inspirado en memorias por capas (trabajo + episódica + semántica). Hoy todo vive en `b.hist` (30 líneas), `b.facts` (10 hechos) y flags sueltos dentro de `Brain`.

### Capa 1 — Memoria de trabajo (RAM)
- Tarea/objetivo activo y su estado (de la máquina de estados).
- Últimas 3 frases dichas por el bot.
- Ventana de conversación activa (quién dijo qué hace poco).
- TTL estricto; **se limpia al completar**: acciones efímeras (`dance`, `goTo`, `wander`, `look`, `stop`) desaparecen apenas terminan (o como máximo a los 75 s, como hoy).
- Nunca se persiste como "pendiente".

### Capa 2 — Log episódico (ring buffer)
- Eventos y chat recientes con timestamp y etiqueta de edad ("hace 40 s").
- Tamaño fijo (p. ej. 50 entradas), auto-podado por edad y cantidad.
- Sirve para entender el contexto inmediato, no para decisiones de largo plazo.

### Capa 3 — Memoria semántica durable (por bot)
Archivo versionado `mcp/data/bots/<nombre>.memory.json` (JSON primero; SQLite solo si crece mucho). Categorías:
| Categoría | Ejemplos |
|---|---|
| `players` / entidades | "Alejo28mil es el jugador principal" |
| `places` | "casa de madera en (x, y, z)" |
| `deeds` / intercambios | "entregó 1 diamante a Alejo28mil" (importante, no se borra solo) |
| `preferences` / reglas | personalidad, "le gusta construir" |
| `goals` | objetivos abiertos o guardados para después (T25) |

Operaciones explícitas: `write`, `update`, `forget` (por id o categoría), con **deduplicación** (misma clave → actualizar, no duplicar) e importancia (`core` no expira; `minor` puede caducar).

### Recuperación selectiva (top-K)
En cada turno, `retrieval.ts` arma el contexto con: capa 1 completa + últimas N de capa 2 + **top-K** (p. ej. 3–5) recuerdos de capa 3 relevantes a la consulta/evento. Presupuesto fijo de tokens por turno, así el costo se mantiene pequeño aunque se jueguen horas.

### Qué se olvida y qué no
- Efímero (bailar, venir, mirar) → se olvida al terminar.
- Hechos completados importantes (entregas, muertes, construcciones) → se guardan como **ya hecho**, consultables pero nunca re-ejecutables salvo nuevo pedido.
- Pedidos nuevos del jugador → abren una tarea nueva; nunca reviven una terminada.

---

## 5. Plan por fases y división de trabajo con OpenCode

Regla general: **cada fase termina con `tsc --noEmit` limpio + 107+ tests unitarios en verde + prueba en el juego con David antes de commitear.** Ningún cambio de comportamiento mezclado con un movimiento de código.

| Fase | Contenido | Quién programa | Quién revisa / define |
|---|---|---|---|
| **0** | Commit de `AGENTS.md` + `.gitignore` + `TODOS.md` limpio/destrackeado + este plan | — | David aprueba |
| **1** | Scaffold TS + Zod en `mcp/`: `tsconfig.json` estricto, scripts `typecheck` y `build`, TS 5.x como devDependency; mover helpers puros (`live.js`, `schema.js`, `store.js`) a TS sin cambiar comportamiento | OpenCode | Nosotros: revisar diff, tipos y tests |
| **2** | Extraer `memory/`: motor de 3 capas + `retrieval.ts` + tests (TTL, olvido al completar, dedupe, top-K, persistencia) | OpenCode, contra interfaces que definimos | **Nosotros diseñamos las interfaces y esquemas de memoria** |
| **3** | Extraer `state/` (máquina de estados + reporte honesto de errores T45) y dividir `brain/` en `reflex`, `planner`, `guardrails`, `prompts`; `execution/` con `results.ts` y `delivery.ts` | OpenCode por módulo, uno a la vez | **Nosotros diseñamos la máquina de estados y los guardrails**; revisión línea por línea |
| **4** | `perception/`: visión realista de superficie / línea de vista (T46) + inventario primero | Nosotros el diseño; OpenCode partes mecánicas | Nosotros + prueba en juego (arena, tierra bajo el río) |
| **5** | Desacoplar `MINDCRAFT_BRAIN=0` y probar **OpenCode** (`opencode run --auto -m <modelo-gratis>`) como cerebro en vivo de Mateo (T47) y como runner de tests | OpenCode ejecuta pruebas | Nosotros verificamos logs y juego |

Puertas obligatorias para cualquier entrega de OpenCode:
1. `tsc --noEmit` sin errores.
2. `npm test` (runs `scripts/run-tests.mjs` with Node 20 on PATH: `C:\Users\Desk\.local\node-v20.18.1-win-x64`; the `node --test "tests/unit/*.test.js"` glob does not expand in PowerShell) desde `mcp/` con todos los tests en verde (hoy 107).
3. `git status` / `git diff` revisados por nosotros: que no toque archivos fuera del alcance, ni `src/`, ni haga commit/push.
4. Nunca aceptar el "terminé, todo bien" de OpenCode sin comprobarlo.

Después del refactor (ya sobre la base nueva): T25 (pensamiento para tareas ambiguas), T34 (memoria a largo plazo/personalidad), T33/T23 (coordinación y atribución), y al final el reto del Ender Dragon.
