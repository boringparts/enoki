import {
  issuedEdgeTokenSchema,
  type DisconnectionReport,
  type ObservationEnvelope,
} from "@enoki/core";

export type ScenarioContext = {
  readonly url: string | URL;
  readonly adminToken: string;
  readonly clock: { readonly now: () => number };
};

export type ScenarioObservation = Omit<ObservationEnvelope, "observedAt"> & {
  readonly observedAt?: number;
};

export async function scenarioRequest(
  url: ScenarioContext["url"],
  method: string,
  path: string,
  token: string,
  body?: object,
): Promise<Response> {
  const response = await fetch(new URL(`/api/${path}`, url), {
    method,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`${path} request failed with HTTP ${response.status}`);
  }
  return response;
}

/** Runs scenario writes against the same authenticated HTTP endpoints as a real observer. */
export function createScenarioClient(context: ScenarioContext) {
  return {
    async issueEdgeToken(observerId: string) {
      const response = await scenarioRequest(
        context.url,
        "POST",
        "edge-tokens",
        context.adminToken,
        { observerId },
      );
      return issuedEdgeTokenSchema.parse(await response.json());
    },
    /** Uses the scenario clock unless the envelope has an explicit observation time. An optional recovery report accompanies the envelope in a batch. */
    async ingest(
      edgeToken: string,
      envelope: ScenarioObservation,
      disconnectionRecord?: DisconnectionReport,
    ): Promise<void> {
      const observation = {
        ...envelope,
        observedAt: envelope.observedAt ?? context.clock.now(),
      };
      const response = await scenarioRequest(
        context.url,
        "POST",
        "ingest",
        edgeToken,
        disconnectionRecord === undefined
          ? observation
          : { envelopes: [observation], disconnectionRecord },
      );
      await response.body?.cancel();
    },
  };
}
