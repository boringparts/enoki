import type { WebAppType } from "@enoki/api";
import type { caseSurfaceSchema } from "@enoki/core";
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
