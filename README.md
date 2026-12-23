# mineflayer-mcp

An MCP server that lets an AI agent play Minecraft (Java Edition). It is a tool layer on top of
[Mineflayer](https://github.com/PrismarineJS/mineflayer): the agent says *what* to do (`collect 20 iron_ore`,
`build` a house from a blueprint, `attack` a blaze), and the server does the walking, digging, aiming and checking.

There is no agent in here. The thinking is done by whatever MCP client you connect: Claude Code, Claude Desktop, Codex,
Cursor or your own.

```
MCP client (the agent)
   │  tools: go_to, collect, craft, build, attack, look …        every result ends with an observation
   ▼
mineflayer-mcp
   ├─ actions      one at a time, interruptible, with a checked result: OK / FAILED / INTERRUPTED and why
   ├─ perception   the world as text: maps, slices, ores, mobs in sight, dangers
   └─ reflexes     what cannot wait for the agent's next call ───►  decision API (you set this up, step 3)
   ▼
Mineflayer ──► Minecraft server
```

## Results

**From an empty inventory to a dead ender dragon in 2 h 7 min**, in survival on normal difficulty, played by Claude Opus 5.6
in Claude Code, with Gemini Decision 2 for the reflexes:

| Iron pickaxe | Diamonds | Full diamond armor | Nether | Fortress | Stronghold | The End | Dragon dead |
|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| 0:06 | 0:12 | 0:15 | 0:21 | 0:26 | 1:35 | 1:36 | **2:07** |

It took 608 actions, half of them done within 2.6 seconds, and 4 deaths, all after entering the End. This is the best of the
five runs that got there from nothing. The other four, with other versions of the tools, took between 4 h 23 min and
24 h 43 min. Three agents played it in turn, each going by the notes of the one before. The first was told nothing about the
map, but the tools had been improved on that map before.

**No deaths in 162 tries at 27 dangerous scenes**, with the player mostly in iron armor and the agent taking four seconds
between two calls. Each scene was played three times with a decision API and three times without. Many are modeled on how
players died in earlier runs. Some of them:

| Scene | Health lost, of 20 (average) |
|---|---|
| An errand with five blazes close by | 0 to 1.7 |
| Three wither skeletons in the open | 1 |
| Hunting two endermen in a group of five | 0 |
| Two creepers walk up while the agent thinks | 0 |
| A harmful cloud underfoot, like dragon's breath | 6 |
| In the middle of a pool of lava | 6.5 to 7 |

**What a call gets done:**

| Call | Result |
|---|---|
| `go_to`, 25 to 60 m through the Nether (no mobs) | arrived on 19 of 20 routes, 23 s on average |
| `go_to`, the same distances in the Overworld (no mobs) | arrived on 20 of 20 routes, 11 s on average |
| `collect` 20 iron ore with an iron pickaxe | 77 s |
| `collect` 14 logs with an iron axe | 15 to 18 s |
| `collect` 24 stone with a stone pickaxe | 27 s |

The scenes and calls were measured with the code in this repository, the full run with the versions just before it.

## What you need

- **Node.js 24** or newer (the TypeScript sources run as they are, there is no build step)
- **A Minecraft Java server that you may join, in offline mode** (`online-mode=false`). Tested with **1.21.11**.
  Logging in with a Microsoft account is not supported.
- An MCP client
- For the reflexes: a **decision API**, hosted or on your own machine ([step 3](#3-set-up-the-reflexes-decision-api))

## Install

### 1. Get the code

```bash
git clone https://github.com/fdsf53451001/mineflayer-mcp.git
cd mineflayer-mcp
npm install
```

`npm install` also applies the fixes in `patches/` to Mineflayer and its pathfinder. The output must show a ✔ for both.
Do not install with `--ignore-scripts`, which would leave them out.

npm also reports some moderate vulnerabilities. They are in the packages that Mineflayer uses for logging in with Microsoft,
which is not used here. **Do not run `npm audit fix --force`**: it installs a years-old Mineflayer that does not work with this.

### 2. Have a server to play on

If you have none, this starts one with Docker that only your own machine can reach (`EULA=TRUE` means that you accept the
[Minecraft EULA](https://aka.ms/MinecraftEULA)):

```bash
docker run -d --name mc -p 127.0.0.1:25565:25565 \
  -e EULA=TRUE -e VERSION=1.21.11 -e ONLINE_MODE=FALSE itzg/minecraft-server
docker logs -f mc
```

The first start takes a while. When the log says `Done`, the server is ready; leave the log with Ctrl+C.

With a server of your own, set `online-mode=false` in `server.properties`. In offline mode anybody who can reach the server
can join under any name, so keep it on your machine or in a private network, or use a whitelist.

### 3. Set up the reflexes (decision API)

An agent takes seconds between two calls, and a zombie lands a blow every second. So the player reacts by itself in between:

| | Decides | Examples |
|---|---|---|
| **Built in**, ten times a second | fixed rules | hit back at a mob within reach, shield up against an arrow, out of lava, up for air |
| **Decision API**, when something happens | a small, fast model | hurt while mining: go on, fight, run, eat or leave the spot? A player says something: stop for it? |

The built-in part needs nothing. The second part is a service that you choose and set up here. (You can skip this step and
come back later: [without a decision API](#without-a-decision-api) simple rules answer those questions.)

The service must speak the **System One protocol** (`POST …/v1/systemone`): it takes a situation and typed questions, and
answers with probabilities within a fraction of a second. A chat model does not do that, so a normal `/chat/completions`
address does not work here.

#### a) Choose a service

A hosted one is the easy way. Take Ollama if you have a strong GPU or if nothing may leave your machine.

| | `MC_DECISION_URL` | `MC_DECISION_MODEL` | `MC_DECISION_KEY` |
|---|---|---|---|
| **TypeSafe** (makers of Jev) | `https://api.typesafe.ai/v1` | `jev-latest` | from [console.typesafe.ai/keys](https://console.typesafe.ai/keys) |
| **OpenRouter** (needs credit on the account) | `https://openrouter.ai/api/v1` | `typesafe/jev-1.14` | from [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys) |
| **Ollama**, on your machine | `http://localhost:11434/v1` | `nimble` or `tev1` | leave it out |
| anything else that speaks System One | its address up to and including `/v1` | as it names it | as it needs |

Google's Gemini API has decision models too, but under another address and format (`/v1beta/decisions`). It works only through
a gateway that offers them as System One.

#### b) Check it

This asks the service a made-up question as long as the real ones and shows how long the answer takes. Run it in the project
folder (macOS or Linux; in PowerShell set each value first, like `$env:MC_DECISION_URL="…"`):

**TypeSafe or OpenRouter**, with the values from the table:

```bash
MC_DECISION_URL=https://api.typesafe.ai/v1 \
MC_DECISION_MODEL=jev-latest \
MC_DECISION_KEY=your-key \
npm run check-decision
```

**Ollama**: install it from [ollama.com/download](https://ollama.com/download) and start it. It must be version 0.35 or newer.

`nimble` is a download of about 9 GB, which must also fit into memory next to Minecraft; `tev1` is half of that.

```bash
ollama --version
ollama pull nimble

MC_DECISION_URL=http://localhost:11434/v1 \
MC_DECISION_MODEL=nimble \
npm run check-decision
```

Ollama puts a model away after five idle minutes, and loading it again takes longer than a reflex can wait. Start it with
`OLLAMA_KEEP_ALIVE=-1` ([how](https://docs.ollama.com/faq)) so that the model stays loaded.

Either way it should end with a line like this:

```
OK in 180 ms: stop 0.97, flee_zombie 0.51
```

An answer that takes more than 3 seconds is not waited for. If yours is near that, take a smaller model or a hosted service.

| It says | Meaning |
|---|---|
| `HTTP 401` or `HTTP 403` | the key is wrong or missing |
| `HTTP 402` | no credit left at the service |
| `HTTP 404` … `model … not found` | the model name is wrong. With Ollama: `ollama pull` it first |
| another `HTTP 404`, or `no System One answer in the reply` | wrong address, or a service without System One |
| `HTTP 400` … `tokens` | the model takes only shorter questions (`tev1:0.8b` does): use a larger one |
| `fetch failed (ECONNREFUSED)` | nothing is running at that address. With Ollama: start it |
| `no answer within …` | too slow for this machine: a smaller model, or a hosted service |

### 4. Connect your client

Use the full path to `src/mcp.ts`, and the three values that worked in step 3 (leave the `MC_DECISION_…` lines out if you
skipped it, and the key if your service needs none).

**Claude Code** (`-s user` makes it available in every folder; `claude mcp list` shows whether it runs)

```bash
claude mcp add -s user minecraft \
  -e MC_DECISION_URL=https://api.typesafe.ai/v1 \
  -e MC_DECISION_MODEL=jev-latest \
  -e MC_DECISION_KEY=your-key \
  -- node /full/path/to/mineflayer-mcp/src/mcp.ts
```

To change a value later, run `claude mcp remove -s user minecraft` and add it again.

**Codex**

```bash
codex mcp add minecraft \
  --env MC_DECISION_URL=https://api.typesafe.ai/v1 \
  --env MC_DECISION_MODEL=jev-latest \
  --env MC_DECISION_KEY=your-key \
  -- node /full/path/to/mineflayer-mcp/src/mcp.ts
```

**Claude Desktop, Cursor and others** read a JSON file. In Claude Desktop you find it under Settings → Developer → Edit Config,
for Cursor it is `~/.cursor/mcp.json`. Restart the client afterwards.

```json
{
  "mcpServers": {
    "minecraft": {
      "command": "node",
      "args": ["/full/path/to/mineflayer-mcp/src/mcp.ts"],
      "env": {
        "MC_DECISION_URL": "https://api.typesafe.ai/v1",
        "MC_DECISION_MODEL": "jev-latest",
        "MC_DECISION_KEY": "your-key"
      }
    }
  }
}
```

The key is then in your client's configuration: do not commit that file. Your Minecraft server is not at `127.0.0.1:25565`?
Add `MC_HOST` and `MC_PORT` in the same way ([all settings](#settings)).

### 5. Play

Start your client and ask for something:

> Join the Minecraft server, look around, and get a wooden pickaxe.

The player appears in the world as `McpBot` when the agent calls `join`, and leaves with `leave`. The answer to `join` says
which reflexes are at work. It has just asked the decision API to find out:

| It says | Meaning |
|---|---|
| `reflexes: decision API, jev-latest at https://…, answers in 180 ms` | all is well |
| `… DOES NOT ANSWER: …` | see the table in step 3b. Until it answers, the player goes by rules |
| `reflexes: by rules, no decision API is set up` | right if you skipped step 3. Otherwise the settings did not reach the server: check the client's configuration, then restart the client |
| `wrong setting: …` | what to correct in the client's configuration |

If the service fails later on, an event in one of the next results says so, and another one when it is back.

## More on the decision API

### Without a decision API

The server works without one. Simple rules then answer the same questions, and they also step in whenever the service fails or
takes longer than 3 seconds. In our tests (27 staged dangers, three times each) nobody died either way. The rules are blunter,
though: they know that it hurts and from whom, not what the player is in the middle of.

`MC_REFLEXES=off` turns all reflexes off, the built-in ones too: the player no longer fights back, flees, eats or raises its
shield unless your agent asks for it. An action still ends when the player is hurt, and the player still swims up for air and
steps off a cactus or a fire.

### What it sends

Each question carries what the player sees at that moment: position, health, inventory, mobs, and the names of players nearby.
**Chat that is meant for the player is sent too, word for word and with the sender's name**: what names it, what is whispered
to it, and everything while only one other player is online. It goes to the service you chose, and with Ollama it stays on your
machine. If other people play on the server, tell them, or go without.

### What it costs

In our test games it was asked about 17 times per hour of play, with one to three thousand tokens each time. See your service's
price list; at the price of Jev in December 2026 that is far below one cent per hour.

### Which model

The thresholds were tuned with Google's Gemini Decision 2 behind a System One gateway. Other models speak the same protocol, but
their probabilities can differ. If the player gives up its work too easily or too late, try another model. A fixed version
(such as `typesafe/jev-1.14`) behaves the same tomorrow, `jev-latest` changes with new releases.

What we have really played with is Gemini Decision 2. The protocol was also tried with a small `tev1` on Ollama. The settings
for TypeSafe and OpenRouter are taken from their documentation, so let the check in step 3b tell you whether yours work.

## Settings

All are environment variables, set in your MCP client. Switches take `on` or `off`. `join` can override host, port, version,
name and build protection.

| Variable | Default | |
|---|---|---|
| `MC_HOST`, `MC_PORT` | `127.0.0.1`, `25565` | the server to join |
| `MC_VERSION` | `1.21.11` | its Minecraft version, or `auto` to detect it |
| `MC_BOT_NAME` | `McpBot` | player name, 3-16 letters, digits or underscores |
| `MC_DECISION_URL`, `MC_DECISION_MODEL`, `MC_DECISION_KEY` | – | the decision API, [step 3](#3-set-up-the-reflexes-decision-api) |
| `MC_REFLEXES` | `on` | `off`: the player does not defend itself, eat or flee on its own |
| `MC_PROTECT_BUILDS` | by server | never break blocks that are part of a build. On for every server that is not on your machine |
| `MC_CALL_SECONDS` | `50` | after this long a call returns `STILL GOING ON` and the action goes on. Keep it below your client's time limit for a tool call (Codex: 60 s) |
| `MC_DATA_ROOT` | `data/` in the project | logs, and what the player remembers of chests and beds |
| `MC_ALLOW_CODE` | `off` | `on` adds `run_js`, see [Safety](#safety) |

## Tools

| | |
|---|---|
| Session | `join` `leave` `reload` |
| Look | `observe` `look` `find` `find_flat` `inspect` |
| Move | `go_to` `explore` `follow` `sail` `move_away` `enter_portal` `cover_walk` |
| Gather and make | `collect` `dig` `pickup` `craft` `smelt` `chest` |
| Build and farm | `build` `place` `use` `plant` `lure` |
| Fight and survive | `attack` `shoot` `use_item` `eat` `equip` `sleep` |
| Others | `say` `give` `drop` |
| Flow | `wait` `stop` |
| Know-how | `read_skill`: notes on combat, mining, building, farming, redstone, the Nether, the End and more (`skills/*.md`) |

How they behave:

- **Every result ends with an `<observation>`**: position, health, inventory, mobs, events. What has not changed is left out;
  `observe` gives everything.
- **Actions run one at a time.** With `wait=false` one starts and returns at once, so that the agent can think meanwhile. The
  next action waits for it and only runs if it succeeded.
- **An action stops when something presses**, a reflex deals with it, and the action is taken up again. The result says so.
- **`reload`** restarts the player from the source files while the client stays connected, so you can change a tool and try it.

## Safety

- An agent connected to this server can do in the world what a player can, including breaking things and talking to others.
  Join only servers whose owner is fine with that.
- On a server that is not on your machine, blocks that are part of a build are not broken unless `protect_builds=false`. This
  goes by what looks natural and what does not. It is a safeguard, not a guarantee.
- Chat of other players reaches your agent as text. Treat it as untrusted. It is also kept in `data/<player>/trace.jsonl`, and
  what is meant for the player goes to the [decision API](#what-it-sends).
- `MC_ALLOW_CODE=on` lets the agent run JavaScript in the server process, with your user's full rights and no sandbox. Leave it
  off unless you need it.

## Limits

- Tested on vanilla 1.21.11, on macOS, with one player per server process. For several players, add the server several times
  under different names, each with its own `MC_BOT_NAME`.
- Agents have beaten the Ender Dragon with these tools, but not reliably, and players die on the way. Do not leave one alone
  with things you want to keep.

## Development

```bash
npm test
npm run typecheck
```

Neither needs a Minecraft server.

`data/mcp-body.log` holds the server's log, `data/<player>/trace.jsonl` every action with its result, every question to the
decision API with its answer or failure, and every reflex.

| | |
|---|---|
| `src/mcp.ts` | the front your client talks to; passes everything on, adds `reload` |
| `src/mcp-body.ts` | the player: join, tool calls, observation, taking actions up again |
| `src/tools.ts` | names, descriptions and arguments of the tools |
| `src/actions/` | what the tools do |
| `src/reflex/` | `arbiter.ts` the reflexes, `decision.ts` the decision API |
| `src/perception/`, `src/body/` | the world as text; the connection and its events |

## License

[MIT](LICENSE). Built on [Mineflayer](https://github.com/PrismarineJS/mineflayer) and
[mineflayer-pathfinder](https://github.com/PrismarineJS/mineflayer-pathfinder), both MIT; `patches/` holds parts of them
([notice](patches/LICENSE)). Not affiliated with Mojang or
Microsoft.
