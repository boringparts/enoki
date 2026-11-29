import { nameSchema } from "./name-schema.ts";

export type Greeting = { message: string };

export function greet(name: string): Greeting {
  return { message: `Hello, ${nameSchema.parse(name)}` };
}

export {
  observerIdSchema,
  edgeTokenSummarySchema,
  issuedEdgeTokenSchema,
} from "./edge-credentials.ts";
export * from "./observation-envelope.ts";
export * from "./observation-state.ts";
export * from "./metrics.ts";
export * from "./surfaces.ts";
export * from "./timeline.ts";
export * from "./topology.ts";
export * from "./checks.ts";
export * from "./lenses.ts";
export * from "./knowledge.ts";
