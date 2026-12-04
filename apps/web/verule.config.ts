import { defineConfig } from "@boringparts/verule";

import {
  outcomeViaBlockFrameRule,
  queryHandleStatusConsumedRule,
} from "./scripts/verule-rules.ts";

export default defineConfig({
  tsconfig: "./tsconfig.app.json",
  rules: [queryHandleStatusConsumedRule, outcomeViaBlockFrameRule],
});
