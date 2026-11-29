import { issuedEdgeTokenSchema } from "@enoki/core";

export type ScenarioContext = {
  readonly url: string | URL;
  readonly adminToken: string;
  readonly clock: { readonly now: () => number };
};

export type ScenarioObservation = Readonly<Record<string, unknown>> & {
  readonly observerId: string;
  readonly envelopeId: string;
  readonly observedAt?: number;
};

/** Runs scenario writes against the same authenticated HTTP endpoints as a real observer. */
export function createScenarioClient({
  url,
  adminToken,
  clock,
}: ScenarioContext) {
  async function post(
    path: string,
    token: string,
    payload: object,
  ): Promise<Response> {
    const response = await fetch(new URL(`/api/${path}`, url), {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${path} request failed with HTTP ${response.status}`);
    }
    return response;
  }

  return {
    async issueEdgeToken(observerId: string) {
      const response = await post("edge-tokens", adminToken, { observerId });
      return issuedEdgeTokenSchema.parse(await response.json());
    },
    /** Uses the scenario clock unless the envelope already has an explicit observation time. */
    async ingest(
      edgeToken: string,
      envelope: ScenarioObservation,
    ): Promise<void> {
      const response = await post("ingest", edgeToken, {
        ...envelope,
        observedAt: envelope.observedAt ?? clock.now(),
      });
      await response.body?.cancel();
    },
  };
}
