import type { Locale } from "./locales";
import type appearance from "./messages/de/appearance.json";
import type cards from "./messages/de/cards.json";
import type connections from "./messages/de/connections.json";
import type frame from "./messages/de/frame.json";
import type tokens from "./messages/de/tokens.json";
import type workflows from "./messages/de/workflows.json";

// Makes an unknown key of a text fail the typecheck.
declare module "next-intl" {
  interface AppConfig {
    Locale: Locale;
    Messages: {
      frame: typeof frame;
      appearance: typeof appearance;
      cards: typeof cards;
      connections: typeof connections;
      tokens: typeof tokens;
      workflows: typeof workflows;
    };
  }
}
