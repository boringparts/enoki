import type { WebAppType } from "@enoki/api";
import type {
  caseSurfaceSchema,
  FleetSurface,
  GlobalSurface,
} from "@enoki/core";
import type { hc } from "hono/client";

// Checked by vue-tsc against the API package's built declarations.
export async function readCases(client: ReturnType<typeof hc<WebAppType>>) {
  const session = await client.api.session.$get({ query: {} });
  session.status satisfies 204 | 400 | 401 | 500;
  if (session.status === 401) (await session.json()).code satisfies string;

  const result = await client.api.cases.$get({ query: { node: "n", at: "0" } });
  result.status satisfies 200 | 400 | 401 | 500 | 503;
  if (result.status === 200)
    (await result.json()) satisfies ReturnType<typeof caseSurfaceSchema.parse>;

  // @ts-expect-error Session checks accept no query fields.
  await client.api.session.$get({ query: { at: "0" } });
  // @ts-expect-error The node filter is named node.
  await client.api.cases.$get({ query: { nodde: "n" } });
  // @ts-expect-error Case writes are outside the Web read contract.
  await client.api.cases.$post({});
}

export async function readFleetSurfaces(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const global = await client.api.global.$get({ query: { at: "0" } });
  global.status satisfies 200 | 400 | 401 | 500 | 503;
  if (global.status === 200) {
    const surface = (await global.json()) satisfies GlobalSurface;
    surface.blocks satisfies GlobalSurface["blocks"];
  }

  const fleet = await client.api.nodes.$get({ query: {} });
  fleet.status satisfies 200 | 400 | 401 | 500 | 503;
  if (fleet.status === 200) {
    const surface = (await fleet.json()) satisfies FleetSurface;
    // @ts-expect-error Only the global surface has its own blocks.
    void surface.blocks;
  }
}
