import type { GameServer } from "./game-server.ts";

import type { CounterBindings } from "./metrics.ts";

export interface Env extends CounterBindings {
  ASSETS: Fetcher;
  GAME: DurableObjectNamespace<GameServer>;
  /** Pause before each bot move at normal speed, in milliseconds. */
  BOT_DELAY_MS?: string;
  /** JSON overrides for the abuse limits; only tests set it. */
  LIMITS?: string;
  /** How long a silent connection counts as alive, in milliseconds; only tests set it. */
  IDLE_CONN_MS?: string;
  /** Header with the client's address; only tests change it. Cloudflare sets the default itself. */
  CLIENT_IP_HEADER?: string;
  /** Secret that opens the statistics import. The route does not exist while it is unset. */
  IMPORT_TOKEN?: string;
}
